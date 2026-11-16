import {parsePolicyContract, contractLabels} from './policy-contract-parser.js';
import {interpretAiContract} from './policy-contract-ai.js';
import {initContractPreparation} from './policy-contract-preparation.js';

const scheduleNames = ['starts_on','expires_on','premium','installment_premium','first_installment_premium','payment_frequency','payment_method','status'];
const money = cents => new Intl.NumberFormat('it-IT', {style:'currency', currency:'EUR'}).format(cents / 100);
const date = value => /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split('-').reverse().join('/') : value;
const tick = () => new Promise(resolve => requestAnimationFrame(resolve));

function initPolicyContracts() {
    document.querySelectorAll('[data-policy-contract]').forEach(form => {
        if (form.dataset.contractBound) return;
        form.dataset.contractBound = 'true';
        const fileInput = form.elements.contract, fields = form.querySelector('[data-contract-fields]');
        const status = form.querySelector('[data-contract-status]'), warnings = form.querySelector('[data-contract-warnings]');
        const save = form.querySelector('[data-contract-save]'), manual = form.querySelector('[data-contract-manual]');
        const schedule = form.querySelector('[data-contract-schedule]'), scheduleStatus = form.querySelector('[data-contract-schedule-status]');
        const fingerprint = form.querySelector('[data-contract-fingerprint]'), refresh = form.querySelector('[data-refresh-contract-schedule]');
        const errors = form.querySelector('[data-contract-errors]'), review = form.elements.contract_reviewed;
        const catalog = JSON.parse(form.querySelector('[data-contract-catalog]').textContent);
        const ai = JSON.parse(form.querySelector('[data-contract-ai]')?.textContent || '{}');
        const aiRead = form.querySelector('[data-contract-ai-read]'), aiUsage = form.querySelector('[data-contract-ai-usage]'), aiRetry = form.querySelector('[data-contract-ai-retry]');
        const transition = form.hasAttribute('data-policy-transition'), renewalSource = form.querySelector('[data-renewal-source]');
        let saveLabel = save.textContent, clearedRenewalNumber = false;
        const initial = Object.fromEntries(Object.keys(contractLabels).map(name => [name, form.elements.namedItem(name)?.value || '']));
        let generation = 0, reading = false, submitting = false, readerAbort, scheduleAbort, scheduleGeneration = 0, scheduleTimer, originalUrl;
        const original=form.querySelector('[data-contract-original]');
        let autoValues = {}, validFile = false, contractVehicles = [], aiInFlight = 0;
        const vehicleDraft=form.querySelector('[data-contract-new-vehicle]'), createVehicle=form.querySelector('[data-create-contract-vehicle]');
        const vehicleValues={};
        let vehicleChoiceTouched=false;
        function toggleVehicleFields() {
            if(!vehicleDraft) return;
            if(form.elements.vehicle_id.value || form.elements.client_asset_id?.value) createVehicle.checked=false;
            vehicleDraft.querySelector('[data-contract-vehicle-fields]').hidden=!createVehicle.checked;
            for(const field of vehicleDraft.querySelectorAll('[data-contract-vehicle-field]')) { field.disabled=!createVehicle.checked; field.required=createVehicle.checked && field.dataset.contractVehicleField==='plate'; }
        }
        function enableSave() {
            const unavailable = submitting || reading || !validFile;
            if (aiRead) {
                aiRead.disabled = unavailable;
                aiRead.hidden = Boolean(aiRetry && !aiRetry.hidden);
            }
            if (aiRetry) aiRetry.disabled = unavailable;
            save.disabled = unavailable || ((transition || form.elements.titles_mode.value === 'automatic') && !fingerprint.value);
        }
        function updateRenewalMode() {
            if(!renewalSource)return;
            const normalize=value=>String(value||'').trim().replace(/\s+/g,' ').toLocaleUpperCase('it');
            const changed=normalize(form.elements.company.value)!==normalize(renewalSource.dataset.company);
            const number=form.elements.number, product=form.elements.product;
            if(changed && normalize(number.value)===normalize(renewalSource.dataset.number)) { number.value=''; clearedRenewalNumber=true; }
            else if(!changed && clearedRenewalNumber && !number.value) { number.value=renewalSource.dataset.number; clearedRenewalNumber=false; }
            if(changed && product?.value && product.value===renewalSource.dataset.product) product.value='';
            form.elements.status.value=changed ? 'active' : 'renewed';
            form.querySelector('[data-contract-company-change]').hidden=!changed;
            form.querySelector('[data-contract-renewal-note]').hidden=changed;
            saveLabel=changed ? 'Conferma nuova polizza' : 'Conferma rinnovo';
            if(!submitting)save.textContent=saveLabel;
        }
        function addWarning(message) { const item = document.createElement('li'); item.textContent = message; warnings.append(item); warnings.hidden = false; return item; }
        function missingFields() {
            const names=['number','category','company','starts_on','expires_on'];
            if(transition || form.elements.titles_mode.value==='automatic') names.push('premium','payment_frequency','payment_method');
            return names.filter(name=>!form.elements.namedItem(name)?.value);
        }
        function updateMissing() {
            warnings.querySelector('[data-contract-required]')?.remove();
            const missing=missingFields();
            if(missing.length) {
                const item=addWarning('Da completare: '); item.dataset.contractRequired='true';
                for(const name of missing) {
                    const button=document.createElement('button'); button.type='button'; button.className='contract-field-jump'; button.textContent=contractLabels[name];
                    button.addEventListener('click',()=>{ const field=form.elements.namedItem(name); const details=field.closest('details'); if(details)details.open=true; field.scrollIntoView({block:'center'}); field.focus({preventScroll:true}); }); item.append(button);
                }
            }
            warnings.hidden=!warnings.children.length;
            return missing;
        }
        function showFields() { fields.hidden = false; form.querySelector('[data-contract-initial-cancel]').hidden = true; }
        function fieldNote(field, message) {
            if (!field) return;
            const parent = field.closest('.form-g');
            if (!parent) return;
            let note = parent.querySelector('.contract-field-note');
            if (!note) { note = document.createElement('p'); note.className = 'contract-field-note'; parent.append(note); }
            note.textContent = message;
        }
        function invalidateSchedule() {
            scheduleGeneration++; scheduleAbort?.abort(); clearTimeout(scheduleTimer);
            fingerprint.value = ''; schedule.hidden = true; review.checked = false; enableSave();
            scheduleTimer = setTimeout(renderSchedule, 350);
        }
        async function renderSchedule() {
            clearTimeout(scheduleTimer);
            const manualTitles = form.elements.titles_mode.value === 'manual';
            refresh.hidden = manualTitles && !transition; schedule.hidden = true; fingerprint.value = ''; enableSave();
            if (manualTitles && !transition) { scheduleStatus.textContent = 'La polizza sarà salvata senza titoli. Potrai inserirli dalla sezione Titoli e pagamenti.'; return; }
            const values = transition ? Object.fromEntries([...new FormData(form)].filter(([name,value]) => typeof value === 'string' && !['cancel_titles[]','contract_reviewed','schedule_fingerprint'].includes(name)).map(([name,value]) => [name,value || null])) : Object.fromEntries(scheduleNames.map(name => [name, form.elements.namedItem(name)?.value || null]));
            if (transition) values.cancel_titles = [...form.querySelectorAll('[name="cancel_titles[]"]:checked')].map(field => field.value);
            if (scheduleNames.filter(name => !['installment_premium','first_installment_premium'].includes(name)).some(name => !values[name])) {
                scheduleStatus.textContent = 'Completa decorrenza, scadenza, premio totale, frazionamento e metodo di pagamento per vedere i titoli.'; return;
            }
            const current = ++scheduleGeneration;
            scheduleAbort?.abort(); scheduleAbort = new AbortController();
            scheduleStatus.textContent = 'Calcolo dei titoli…';
            try {
                const response = await fetch(form.dataset.scheduleUrl, {method:'POST', credentials:'same-origin', signal:scheduleAbort.signal, headers:{Accept:'application/json', 'Content-Type':'application/json', 'X-CSRF-TOKEN':form.elements._token.value}, body:JSON.stringify(values)});
                const data = await response.json();
                if (current !== scheduleGeneration || !form.isConnected) return;
                if (!response.ok) { scheduleStatus.textContent = Object.values(data.errors || {}).flat().join(' ') || 'Impossibile calcolare i titoli. Riprova.'; return; }
                const table = document.createElement('table'), caption = document.createElement('caption'), head = document.createElement('thead'), body = document.createElement('tbody');
                const receipts = data.rows.filter(row => row.direction !== 'refund').reduce((sum,row) => sum + row.amount_cents, 0), refunds = data.rows.filter(row => row.direction === 'refund').reduce((sum,row) => sum + row.amount_cents, 0);
                caption.textContent = `${data.rows.length} ${data.rows.length === 1 ? 'titolo' : 'titoli'} / Da incassare ${money(receipts)}${refunds ? ` / Da rimborsare ${money(refunds)}` : ''}`;
                const header = document.createElement('tr');
                for (const [label, cls] of [['Scadenza',''],['Copertura','contract-coverage'],['Importo','']]) { const cell = document.createElement('th'); cell.scope = 'col'; cell.textContent = label; cell.className = cls; header.append(cell); }
                head.append(header);
                for (const row of data.rows) {
                    const tr = document.createElement('tr');
                    for (const [value, cls] of [[date(row.due_on),''],[row.kind === 'adjustment' ? 'Conguaglio separato' : `${date(row.coverage_from)} – ${date(row.coverage_to)}`,'contract-coverage'],[`${money(row.amount_cents)}${row.direction === 'refund' ? ' da rimborsare' : ''}`,'']]) { const td = document.createElement('td'); td.textContent = value; td.className = cls; tr.append(td); }
                    body.append(tr);
                }
                table.append(caption, head, body); schedule.replaceChildren(table); schedule.hidden = false;
                fingerprint.value = data.fingerprint;
                scheduleStatus.textContent = `${data.scheduled ? `Sostituzione programmata dal ${date(form.elements.starts_on.value)}. La vecchia polizza resta operativa fino al cambio. ` : ''}${manualTitles ? 'I titoli ordinari andranno inseriti manualmente. Gli eventuali conguagli elencati saranno creati alla conferma.' : 'Questi titoli saranno creati alla conferma.'} Incassi e rimborsi effettivi si registrano quando avvengono.${data.cancelled_cents ? ` Residui della vecchia polizza da annullare${data.scheduled ? ' alla decorrenza' : ''}: ${money(data.cancelled_cents)}. Gli incassi ricevuti restano conservati.` : ''}`;
            } catch (error) { if (error.name !== 'AbortError' && current === scheduleGeneration) scheduleStatus.textContent = 'Calcolo non disponibile. Controlla la connessione e premi Ricalcola titoli.'; }
            finally { if (current === scheduleGeneration) enableSave(); }
        }
        function differences() {
            if (!catalog.quote) return;
            const root = form.querySelector('[data-contract-differences]'), list = form.querySelector('[data-contract-difference-list]');
            list.replaceChildren();
            for (const [name, before] of Object.entries(catalog.quote)) {
                if (['merit_class_cu','merit_class_internal','installment_premium'].includes(name)) continue;
                const field = form.elements.namedItem(name), after = field?.value || '';
                const same = name === 'premium' ? Math.round(Number(before) * 100) === Math.round(Number(after) * 100) : String(before ?? '') === after;
                if (same) continue;
                const item = document.createElement('li');
                const display = value => name === 'premium' ? money(Math.round(Number(value) * 100)) : name.endsWith('_on') ? date(value) : name === 'supplier_agency_id' ? Object.values(catalog.agencies).flat().find(agency => String(agency.id) === String(value))?.name || 'Non indicata' : value || 'Non indicato';
                item.textContent = `${contractLabels[name] || 'Veicolo collegato'}: preventivo ${display(before)}; contratto ${display(after)}.`;
                list.append(item);
            }
            if(createVehicle?.checked) { const item=document.createElement('li'); item.textContent='Veicolo da registrare e collegare al contratto: '+vehicleDraft.querySelector('[data-contract-vehicle-field="plate"]').value+'.'; list.append(item); }
            root.hidden = !list.children.length;
            form.elements.quote_changes_confirmed.required = !root.hidden;
            form.elements.quote_changes_confirmed.checked = false;
        }
        async function setField(name, value) {
            const field = form.elements.namedItem(name);
            if (!field) return false;
            if (field.tagName === 'SELECT') {
                const option = [...field.options].find(option => option.value.toLocaleUpperCase('it') === String(value).toLocaleUpperCase('it'));
                if (!option) { addWarning(`${contractLabels[name]}: “${value}” non è tra le scelte disponibili. Seleziona la voce corretta.`); return false; }
                value = option.value;
            }
            if (field.value && (form.dataset.restore === 'true' || (field.value !== initial[name] && field.value !== autoValues[name]))) {
                if (field.value !== value) addWarning(`${contractLabels[name]}: nel contratto risulta “${value}”; il dato modificato nel modulo è stato conservato.`);
                return false;
            }
            const changed = field.value !== value;
            field.value = value; autoValues[name] = value;
            /** Unchanged parent selections must keep the agency and subbranch already chosen in the quote. */
            if (!changed) return true;
            field.dispatchEvent(new Event('input', {bubbles:true})); field.dispatchEvent(new Event('change', {bubbles:true}));
            if (['company','category'].includes(name)) await tick();
            return true;
        }
        async function linkContractVehicle() {
            if(contractVehicles.length!==1 || !form.elements.vehicle_id) { if(vehicleDraft) { vehicleDraft.hidden=true; createVehicle.checked=false; toggleVehicleFields(); } return; }
            const plate=contractVehicles[0].plate;
            const option=[...form.elements.vehicle_id.options].find(option=>(option.dataset.plate || option.textContent.split('/')[0]).replace(/\s/g,'').toUpperCase()===plate);
            if(option) { await setField('vehicle_id',option.value); fieldNote(form.elements.vehicle_id,'Targa letta nel contratto: '+plate+'. Il veicolo è già nella scheda cliente.'); }
            else fieldNote(form.elements.vehicle_id,'Targa letta: '+plate+'. Puoi salvarla nella scheda cliente insieme alla polizza.');
            if(vehicleDraft) {
                vehicleDraft.hidden=Boolean(option);
                if(!option) for(const field of vehicleDraft.querySelectorAll('[data-contract-vehicle-field]')) {
                    const key=field.dataset.contractVehicleField;
                    if(!field.value || field.value===vehicleValues[key]) { field.value=contractVehicles[0][key] || ''; vehicleValues[key]=field.value; }
                }
                createVehicle.checked=!option && !form.elements.vehicle_id.value && !form.elements.client_asset_id?.value && (!vehicleChoiceTouched || createVehicle.checked);
                toggleVehicleFields();
            }
        }
        async function readFile({useAi = false, retry = false} = {}) {
            if (useAi && (!ai.ready || !validFile || reading || submitting)) return;
            const current = ++generation;
            readerAbort?.abort(); readerAbort = new AbortController();
            reading = false; validFile = false; review.checked = false; warnings.replaceChildren(); warnings.hidden = true;
            contractVehicles=[];
            vehicleChoiceTouched=false;
            if(aiUsage) { aiUsage.hidden=true; aiUsage.textContent=''; }
            if(aiRetry)aiRetry.hidden=true;
            form.querySelector('[data-contract-source]').hidden = true; manual.hidden = true;
            if(originalUrl) { URL.revokeObjectURL(originalUrl); originalUrl=null; }
            if(original) { original.hidden=true; original.removeAttribute('href'); }
            enableSave();
            const file = fileInput.files?.[0];
            if (!file) { status.textContent = 'Carica il contratto PDF per poter confermare la polizza.'; return; }
            if (!/\.pdf$/i.test(file.name) || (file.type && file.type !== 'application/pdf') || file.size > 10 * 1024 * 1024) { status.textContent = 'Scegli un file PDF di massimo 10 MB.'; return; }
            validFile = true; reading = true; manual.hidden = false; enableSave();
            if(original) { originalUrl=URL.createObjectURL(file); original.href=originalUrl; original.hidden=false; }
            const choice = form.querySelector('[data-contract-quote-choice]'); if (choice) choice.hidden = true;
            for (const [name,value] of Object.entries(autoValues)) {
                const field = form.elements.namedItem(name);
                if (field?.value === value && field.value !== initial[name]) { field.value = initial[name]; field.dispatchEvent(new Event('change', {bubbles:true})); }
            }
            autoValues = {}; form.querySelectorAll('.contract-field-note').forEach(note => note.remove());
            form.querySelector('[data-policy-client-picker]')?.dispatchEvent(new Event('contract-client-reset'));
            invalidateSchedule();
            status.textContent = 'Lettura del contratto in corso…';
            try {
                let result, parsed, aiFailure;
                if(useAi) {
                    status.textContent='Lettura AI del contratto in corso…';
                    aiInFlight=current;
                    try {
                        const body=new FormData(); body.append('contract',file); body.append('ai_processing','1'); if(retry)body.append('retry','1');
                        const response=await fetch(ai.url,{method:'POST',credentials:'same-origin',signal:readerAbort.signal,headers:{Accept:'application/json','X-CSRF-TOKEN':form.elements._token.value},body});
                        const data=await response.json();
                        if(current!==generation || !form.isConnected) return;
                        if(!response.ok) { const error=new Error(Object.values(data.errors || {}).flat().join(' ') || 'La lettura AI non è disponibile.'); error.retryAllowed=data.ai_retry_allowed===true; throw error; }
                        parsed=interpretAiContract(data.extraction,catalog);
                        result={skipped:0,ai:true,text:(data.extraction.fields || []).filter(field=>field.quote && field.page).map(field=>`Pagina ${field.page}: ${field.quote}`).join('\n\n')};
                        if(aiUsage) { aiUsage.hidden=false; aiUsage.textContent=data.usage.cached ? 'Lettura precedente riutilizzata: nessun nuovo consumo AI.' : `Consumo AI: ${data.usage.tokens===null ? 'token da verificare' : new Intl.NumberFormat('it-IT').format(data.usage.tokens)+' token'} / ${data.usage.cost}.`; }
                    } catch(error) {
                        if(error.name==='AbortError' || current!==generation) return;
                        aiFailure='Lettura AI non completata. '+error.message+' Sono mostrati i dati riconosciuti dalla lettura standard.';
                        if(aiRetry)aiRetry.hidden=!error.retryAllowed;
                    } finally { if(aiInFlight===current)aiInFlight=0; }
                }
                if(!parsed) {
                    const {readPolicyContract}=await import('./policy-contract-reader.js');
                    result=await readPolicyContract(file,form.dataset.ocrBase,message=>{ if(current===generation)status.textContent=message; },readerAbort.signal);
                    if(current!==generation || !form.isConnected) return;
                    parsed=parsePolicyContract(result.text,catalog);
                    if(aiFailure)parsed.warnings.unshift(aiFailure);
                }
                contractVehicles=parsed.vehicles || [];
                for (const name of ['category','company', ...Object.keys(parsed.values).filter(name => !['category','company'].includes(name))]) {
                    if (current !== generation) return;
                    if (parsed.values[name] !== undefined) await setField(name, parsed.values[name]);
                }
                if(parsed.values.tacit_renewal===undefined && !transition) { await setField('tacit_renewal',''); fieldNote(form.elements.tacit_renewal,'Non indicato nel contratto.'); }
                for(const [name,note] of Object.entries(parsed.notes || {})) if(parsed.values[name]!==undefined && autoValues[name]===parsed.values[name]) fieldNote(form.elements.namedItem(name),note);
                await linkContractVehicle();
                const firstDetails=form.querySelector('[data-contract-first-installment]');
                if(firstDetails) firstDetails.open=Boolean(form.elements.first_installment_premium.value && form.elements.first_installment_premium.value!==form.elements.installment_premium.value);
                for (const message of parsed.warnings) addWarning(message);
                if (result.skipped) addWarning(`${result.skipped} pagine non sono state lette automaticamente. Controlla il documento completo.`);
                const picker = form.querySelector('[data-policy-client-picker]');
                const selectedName = picker?.querySelector('[name="client_id"]')?.value ? picker.querySelector('[data-client-search]').value : catalog.client?.name;
                if (selectedName && parsed.client.name && selectedName.trim().toLocaleUpperCase('it') !== parsed.client.name.trim().toLocaleUpperCase('it')) addWarning(`Contraente da verificare: nel contratto è indicato “${parsed.client.name}”, mentre hai selezionato “${selectedName}”.`);
                picker?.dispatchEvent(new CustomEvent('contract-client-read', {detail:parsed.client}));
                form.dispatchEvent(new Event('contract-data-read'));
                form.querySelector('[data-contract-text]').textContent = result.text || 'Nessun testo leggibile trovato.';
                form.querySelector('[data-contract-source] summary').textContent=result.ai ? 'Consulta i riferimenti letti dall’AI' : 'Consulta il testo letto dal contratto';
                form.querySelector('[data-contract-source]').hidden = false;
                const missing = updateMissing();
                for (const name of missing) fieldNote(form.elements.namedItem(name), 'Da completare: dato non riconosciuto nel contratto.');
                const count = Object.values(autoValues).filter(value=>value!=='').length;
                status.textContent = count ? `Lettura completata: ${count} ${count === 1 ? 'campo compilato' : 'campi compilati'}. Controlla i dati prima di confermare.` : 'Nessun dato riconosciuto con certezza. Puoi compilare i campi controllando il contratto.';
            } catch (error) {
                if (current !== generation) return;
                status.textContent = error.message?.startsWith('Il PDF') || error.message?.startsWith('La lettura') ? error.message : 'Non è stato possibile leggere il PDF. Puoi riprovare con una copia leggibile oppure compilare i dati controllando il contratto.';
            } finally {
                if (current === generation) { reading = false; manual.hidden = true; showFields(); differences(); await renderSchedule(); enableSave(); }
            }
        }
        fileInput.addEventListener('change', () => void readFile());
        createVehicle?.addEventListener('change',()=>{ vehicleChoiceTouched=true; toggleVehicleFields(); differences(); });
        form.addEventListener('change',event=>{ if(['vehicle_id','client_asset_id'].includes(event.target.name)) toggleVehicleFields(); });
        aiRead?.addEventListener('click', () => void readFile({useAi: true}));
        aiRetry?.addEventListener('click', () => void readFile({useAi: true, retry: true}));
        manual.addEventListener('click', () => { const pendingAi=aiInFlight===generation; generation++; readerAbort?.abort(); reading = false; manual.hidden = true; showFields(); status.textContent = 'Lettura interrotta. Completa i dati controllando il contratto.'; if(pendingAi && aiUsage) { aiUsage.hidden=false; aiUsage.textContent='La richiesta AI era già partita e potrebbe aver generato un consumo. Verifica AI e consumi prima di ripetere la lettura.'; } void renderSchedule(); enableSave(); });
        refresh.addEventListener('click', () => { review.checked = false; void renderSchedule(); });
        form.addEventListener('input', event => {
            if(event.target.name==='company')updateRenewalMode();
            if(event.target.name==='number' && event.target.value)clearedRenewalNumber=false;
            if (!['contract_reviewed','quote_changes_confirmed'].includes(event.target.name)) review.checked = false;
            if (scheduleNames.includes(event.target.name) || (transition && !['contract','contract_reviewed','quote_changes_confirmed'].includes(event.target.name))) invalidateSchedule();
            if (Object.hasOwn(catalog.quote || {}, event.target.name)) differences();
            if(!reading && validFile) {
                const note=event.target.closest('.form-g')?.querySelector('.contract-field-note');
                if(note && event.target.value!==autoValues[event.target.name]) note.remove();
                updateMissing();
            }
        });
        form.addEventListener('change', event => { if(event.target.name==='company')updateRenewalMode(); if (event.target.name === 'titles_mode' || (transition && !['contract','contract_reviewed','quote_changes_confirmed'].includes(event.target.name))) invalidateSchedule(); if(!reading && validFile)updateMissing(); });
        form.querySelector('[data-use-contract-quote]')?.addEventListener('click', () => {
            const select = form.querySelector('[data-contract-quote]');
            if (select.value) window.location.assign(select.value); else select.focus();
        });
        form.addEventListener('submit', async event => {
            if (event.defaultPrevented) return;
            event.preventDefault(); errors.hidden = true;
            if (submitting || save.disabled) return;
            if (!form.reportValidity()) return;
            submitting = true; enableSave(); save.textContent = 'Creazione in corso…';
            try {
                const response = await fetch(form.action, {method:'POST', credentials:'same-origin', headers:{Accept:'application/json', 'X-CSRF-TOKEN':form.elements._token.value}, body:new FormData(form)});
                const data = await response.json();
                if (!response.ok) {
                    const messages = Object.values(data.errors || {}).flat();
                    errors.replaceChildren();
                    for (const message of messages.length ? messages : ['Salvataggio non riuscito. Verifica la sessione e riprova.']) { const p = document.createElement('p'); p.textContent = message; errors.append(p); }
                    errors.hidden = false; errors.focus();
                    if (data.errors?.schedule_fingerprint) invalidateSchedule();
                    return;
                }
                window.location.assign(data.url);
            } catch { errors.textContent = 'Non è arrivata la conferma del salvataggio. Controlla l’elenco polizze in un’altra scheda prima di riprovare; i dati di questo modulo sono conservati.'; errors.hidden = false; errors.focus(); }
            finally { submitting = false; save.textContent = saveLabel; enableSave(); }
        });
        if (form.dataset.restore === 'true') { showFields(); status.textContent = 'I dati inseriti sono conservati. Ricarica il contratto PDF e controllali prima di confermare.'; }
        form.addEventListener('client-context-loaded', () => { review.checked = false; void linkContractVehicle(); differences(); });
        window.addEventListener('pagehide', () => { readerAbort?.abort(); scheduleAbort?.abort(); clearTimeout(scheduleTimer); if(originalUrl)URL.revokeObjectURL(originalUrl); }, {once:true});
        initContractPreparation(form);
        differences();
        updateRenewalMode();
    });
}

document.addEventListener('DOMContentLoaded', initPolicyContracts);
document.addEventListener('livewire:navigated', initPolicyContracts);
