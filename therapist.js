(() => {
    const API = location.hostname === 'localhost'
        ? 'http://localhost:3000'
        : location.hostname === '127.0.0.1'
            ? 'http://127.0.0.1:3000'
            : 'https://api.eringlenwellness.ca';
    const status = document.getElementById('therapistStatus');
    const login = document.getElementById('therapistLogin');
    const application = document.getElementById('therapistApp');
    let currentUser;
    let activeClient;
    let soapEditorSequence = 0;
    const uploadTypes = {
        pdf: 'application/pdf',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        txt: 'text/plain',
        csv: 'text/csv',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    };
    const soapTemplates = [
        ['basic_soap', 'Basic SOAP', 'Brief client report, relevant observations, clinical assessment, and next steps.'],
        ['clinical_soap', 'Clinical SOAP', 'Document clinically relevant subjective and objective findings, treatment, assessment, and plan.'],
        ['detailed_soap', 'Detailed SOAP', 'Use detailed observations, treatment response, assessment, and follow-up planning.'],
        ['follow_up', 'Follow-up note', 'Record changes since the prior visit, response to care, and next follow-up.'],
        ['general_note', 'General note', 'Record a concise non-visit-specific clinical note.'],
        ['massage_soap', 'Massage SOAP note', 'Document client-reported concerns, observations, techniques, treatment response, and plan.'],
        ['massage_follow_up', 'Massage SOAP simple follow-up', 'Capture interval changes, response to massage, and the next care plan.']
    ];

    function show(message, error = false) {
        status.textContent = message;
        status.classList.toggle('error', error);
    }

    async function api(path, options = {}) {
        const response = await fetch(`${API}${path}`, {
            ...options,
            credentials: 'include',
            headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers }
        });
        const data = response.headers.get('content-type')?.includes('application/json')
            ? await response.json()
            : null;
        if (!response.ok) throw new Error(data?.error || `Request failed (${response.status})`);
        return data;
    }

    document.getElementById('therapistLoginForm').addEventListener('submit', async event => {
        event.preventDefault();
        const button = event.currentTarget.querySelector('button');
        button.disabled = true;
        try {
            const email = new FormData(event.currentTarget).get('email');
            const result = await api('/api/v1/auth/login', {
                method: 'POST', body: JSON.stringify({ email })
            });
            show(result.message);
        } catch (error) {
            show(error.message, true);
        } finally {
            button.disabled = false;
        }
    });

    async function loadDashboard() {
        try {
            const query = new URLSearchParams();
            const fromDate = document.getElementById('appointmentFromDate').value;
            const toDate = document.getElementById('appointmentToDate').value;
            if (fromDate && toDate && fromDate > toDate) {
                throw new Error('From date must be on or before to date.');
            }
            if (fromDate) query.set('fromDate', fromDate);
            if (toDate) query.set('toDate', toDate);
            const [{ appointments }] = await Promise.all([
                api(`/api/v1/therapist/dashboard${query.size ? `?${query}` : ''}`)
            ]);
            const list = document.getElementById('therapistAppointments');
            list.replaceChildren();
            if (!appointments.length) list.textContent = 'No appointments found.';
            for (const appointment of appointments) list.append(renderAppointment(appointment));
        } catch (error) {
            show(error.message, true);
        }
    }

    document.querySelectorAll('[data-workspace-tab]').forEach(button => {
        button.addEventListener('click', () => {
            const selected = button.dataset.workspaceTab;
            document.querySelectorAll('[data-workspace-tab]').forEach(tab => {
                const active = tab === button;
                tab.classList.toggle('active', active);
                if (active) tab.setAttribute('aria-current', 'page');
                else tab.removeAttribute('aria-current');
            });
            document.querySelectorAll('[data-workspace-view]').forEach(view => {
                view.hidden = view.dataset.workspaceView !== selected;
            });
            if (selected === 'invoice') loadInvoices().catch(error => show(error.message, true));
        });
    });

    document.querySelectorAll('[data-client-tab]').forEach(button => {
        button.addEventListener('click', () => {
            const selected = button.dataset.clientTab;
            document.querySelectorAll('[data-client-tab]').forEach(tab => {
                const active = tab === button;
                tab.classList.toggle('active', active);
                if (active) tab.setAttribute('aria-current', 'page');
                else tab.removeAttribute('aria-current');
            });
            document.querySelectorAll('[data-client-view]').forEach(view => {
                view.hidden = view.dataset.clientView !== selected;
            });
            if (activeClient) loadClientFileTab(selected).catch(error => show(error.message, true));
        });
    });

    document.getElementById('clientFileSearchForm').addEventListener('submit', async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const button = form.querySelector('button[type="submit"]');
        const results = document.getElementById('clientFileSearchResults');
        results.replaceChildren();
        button.disabled = true;
        try {
            const search = new FormData(form).get('search').trim();
            const { patients } = await api(`/api/v1/therapist/patients?search=${encodeURIComponent(search)}`);
            renderClientDirectory(patients, results, 'No matching client files found.');
        } catch (error) {
            show(error.message, true);
        } finally {
            button.disabled = false;
        }
    });

    function renderClientDirectory(patients, target, emptyMessage) {
        target.replaceChildren();
        if (!patients.length) {
            target.textContent = emptyMessage;
            return;
        }
        const summary = document.createElement('p');
        summary.className = 'client-directory-count';
        summary.textContent = `${patients.length} client file(s)`;
        target.append(summary);
        for (const patient of patients) {
            const card = document.createElement('article');
            card.className = 'appointment-card client-search-card';
            const name = document.createElement('h3');
            name.textContent = patient.displayName;
            const contact = document.createElement('p');
            contact.textContent = `${patient.email}${patient.phone ? ` · ${patient.phone}` : ''} · ${patient.appointmentCount} appointment(s)`;
            card.append(name, contact, actionButton('Open client file', () => openClientFile(patient)));
            target.append(card);
        }
    }

    async function loadClientDirectory() {
        const target = document.getElementById('clientFileSearchResults');
        const { patients } = await api('/api/v1/therapist/patients');
        renderClientDirectory(patients, target, 'No client files found.');
    }

    async function openClientFile(patient) {
        activeClient = null;
        document.querySelector('[data-workspace-tab="client-file"]').click();
        document.getElementById('clientFilePanel').hidden = false;
        document.getElementById('clientFileHeading').textContent = patient.displayName;
        document.getElementById('clientFileSummary').textContent = 'Loading client file...';
        document.getElementById('clientFilePanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
        show(`Loading client file for ${patient.displayName}...`);
        try {
            const { patient: record } = await api(`/api/v1/therapist/patients/${encodeURIComponent(patient.id)}/file`);
            activeClient = record;
            document.getElementById('clientFileHeading').textContent = record.displayName;
            document.getElementById('clientFileSummary').textContent = `Client since ${new Date(record.createdAt).toLocaleDateString()}`;
            const contactForm = document.getElementById('clientContactForm');
            contactForm.elements.namedItem('displayName').value = record.displayName;
            contactForm.elements.namedItem('email').value = record.email;
            contactForm.elements.namedItem('phone').value = record.phone || '';
            const occurredAt = document.querySelector('#clientCommunicationForm [name="occurredAt"]');
            if (!occurredAt.value) occurredAt.value = localDateTimeValue();
            document.querySelector('[data-client-tab="contact"]').click();
            await loadClientAppointments();
            show(`Client file opened for ${record.displayName}.`);
        } catch (error) {
            document.getElementById('clientFileSummary').textContent = `Could not load client file: ${error.message}`;
            show(error.message, true);
        }
    }

    async function loadClientFileTab(tab) {
        if (!activeClient) return;
        if (tab === 'forms') await renderClientForms();
        if (tab === 'appointments') await loadClientAppointments();
        if (tab === 'memos') await renderClientMemos();
        if (tab === 'uploads') await renderClientUploads();
        if (tab === 'communications') await renderClientCommunications();
    }

    document.getElementById('clientContactForm').addEventListener('submit', async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const button = form.querySelector('button[type="submit"]');
        button.disabled = true;
        try {
            const values = Object.fromEntries(new FormData(form));
            const { patient } = await api(`/api/v1/therapist/patients/${activeClient.id}/file`, {
                method: 'PATCH',
                body: JSON.stringify({ displayName: values.displayName, phone: values.phone })
            });
            activeClient = { ...activeClient, ...patient };
            document.getElementById('clientFileHeading').textContent = patient.displayName;
            show('Client contact details saved.');
        } catch (error) {
            show(error.message, true);
        } finally {
            button.disabled = false;
        }
    });

    async function loadClientAppointments() {
        if (!activeClient) return [];
        const target = document.getElementById('clientFileAppointments');
        target.replaceChildren();
        const { appointments } = await api(`/api/v1/therapist/patients/${activeClient.id}/appointments`);
        const appointmentSelect = document.querySelector('#clientCommunicationForm [name="appointmentId"]');
        appointmentSelect.replaceChildren(new Option('Not appointment-specific', ''));
        for (const appointment of appointments) {
            const date = appointment.startAt.replace('T', ' ').slice(0, 16);
            appointmentSelect.add(new Option(`${date} · ${appointment.service}`, appointment.id));
            const card = document.createElement('article');
            card.className = 'appointment-card';
            const heading = document.createElement('h3');
            heading.textContent = appointment.service;
            const metadata = document.createElement('p');
            metadata.textContent = `${date} · ${appointment.durationMinutes} min · ${appointment.status}`;
            const statuses = document.createElement('p');
            statuses.textContent = `Treatment note: ${appointment.noteStatus || 'not started'} · Invoice: ${appointment.invoiceStatus || 'not created'}`;
            card.append(heading, metadata, statuses);
            if (['confirmed', 'completed'].includes(appointment.status)) {
                card.append(noteEditor(appointment.id, 'Add or edit treatment note'));
            }
            target.append(card);
        }
        if (!appointments.length) target.textContent = 'No appointments on file.';
        return appointments;
    }

    async function renderClientForms() {
        const target = document.getElementById('clientFileForms');
        target.replaceChildren();
        const { forms } = await api(`/api/v1/therapist/patients/${activeClient.id}/forms`);
        const records = forms.filter(form => form.intake || form.consent);
        if (!records.length) {
            target.textContent = 'No submitted intake or consent forms are on file.';
            return;
        }
        for (const record of records) {
            const card = document.createElement('article');
            card.className = 'appointment-card';
            const heading = document.createElement('h3');
            heading.textContent = `${record.service} · ${record.startAt.replace('T', ' ').slice(0, 16)}`;
            card.append(heading);
            for (const [label, value] of [['Intake', record.intake], ['Consent', record.consent]]) {
                if (!value) continue;
                const section = document.createElement('section');
                const title = document.createElement('h4');
                title.textContent = label;
                const content = document.createElement('pre');
                content.className = 'data-view';
                content.textContent = JSON.stringify(value, null, 2);
                section.append(title, content);
                card.append(section);
            }
            target.append(card);
        }
    }

    document.getElementById('clientMemoForm').addEventListener('submit', async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const button = form.querySelector('button[type="submit"]');
        button.disabled = true;
        try {
            const values = Object.fromEntries(new FormData(form));
            await api(`/api/v1/therapist/patients/${activeClient.id}/memos`, {
                method: 'POST', body: JSON.stringify(values)
            });
            form.reset();
            await renderClientMemos();
            show('Memo added to the append-only client file.');
        } catch (error) {
            show(error.message, true);
        } finally {
            button.disabled = false;
        }
    });

    async function renderClientMemos() {
        const target = document.getElementById('clientFileMemos');
        target.replaceChildren();
        const { memos } = await api(`/api/v1/therapist/patients/${activeClient.id}/memos`);
        if (!memos.length) target.textContent = 'No memos have been added.';
        for (const memo of memos) {
            const card = document.createElement('article');
            card.className = 'appointment-card';
            const heading = document.createElement('h3');
            heading.textContent = memo.title;
            const body = document.createElement('p');
            body.className = 'client-record-text';
            body.textContent = memo.body;
            const metadata = document.createElement('small');
            metadata.textContent = `${new Date(memo.createdAt).toLocaleString()} · ${memo.author}`;
            card.append(heading, body, metadata);
            target.append(card);
        }
    }

    document.getElementById('clientUploadForm').addEventListener('submit', async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const file = form.elements.namedItem('file').files[0];
        const button = form.querySelector('button[type="submit"]');
        if (!file) return;
        if (file.size < 1 || file.size > 5 * 1024 * 1024) {
            show('Choose a file between 1 byte and 5 MB.', true);
            return;
        }
        const extension = file.name.split('.').pop().toLowerCase();
        const contentType = uploadTypes[extension];
        if (!contentType) {
            show('This file type is not supported.', true);
            return;
        }
        button.disabled = true;
        try {
            const binary = new Uint8Array(await file.arrayBuffer());
            let binaryString = '';
            for (let offset = 0; offset < binary.length; offset += 0x8000) {
                binaryString += String.fromCharCode(...binary.subarray(offset, offset + 0x8000));
            }
            await api(`/api/v1/therapist/patients/${activeClient.id}/files`, {
                method: 'POST',
                body: JSON.stringify({
                    fileName: file.name,
                    contentType,
                    contentBase64: btoa(binaryString)
                })
            });
            form.reset();
            await renderClientUploads();
            show('File uploaded and encrypted.');
        } catch (error) {
            show(error.message, true);
        } finally {
            button.disabled = false;
        }
    });

    async function renderClientUploads() {
        const target = document.getElementById('clientFileUploads');
        target.replaceChildren();
        const { files } = await api(`/api/v1/therapist/patients/${activeClient.id}/files`);
        if (!files.length) target.textContent = 'No files have been uploaded.';
        for (const file of files) {
            const row = document.createElement('article');
            row.className = 'appointment-card client-file-row';
            const title = document.createElement('span');
            title.textContent = `${file.fileName} · ${(file.sizeBytes / 1024).toFixed(1)} KB · ${new Date(file.createdAt).toLocaleString()}`;
            row.append(title, actionButton('Download', async () => downloadClientUpload(file)));
            target.append(row);
        }
    }

    async function downloadClientUpload(file) {
        const { fileName, contentType, contentBase64 } = await api(
            `/api/v1/therapist/patients/${activeClient.id}/files/${file.id}`
        );
        const binary = atob(contentBase64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
        const url = URL.createObjectURL(new Blob([bytes], { type: contentType }));
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        link.click();
        URL.revokeObjectURL(url);
    }

    async function downloadIntakePdf(appointmentId) {
        const response = await fetch(`${API}/api/v1/therapist/appointments/${encodeURIComponent(appointmentId)}/intake.pdf`, {
            credentials: 'include'
        });
        if (!response.ok) {
            const data = response.headers.get('content-type')?.includes('application/json')
                ? await response.json()
                : null;
            throw new Error(data?.error || 'Health intake PDF could not be downloaded.');
        }
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = url;
        link.download = `HealthHistory_${appointmentId.slice(0, 8)}.pdf`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    document.getElementById('clientCommunicationForm').addEventListener('submit', async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const button = form.querySelector('button[type="submit"]');
        button.disabled = true;
        try {
            const values = Object.fromEntries(new FormData(form));
            const occurredAt = new Date(values.occurredAt);
            if (Number.isNaN(occurredAt.getTime())) throw new Error('Enter a valid communication date and time.');
            await api(`/api/v1/therapist/patients/${activeClient.id}/communications`, {
                method: 'POST',
                body: JSON.stringify({
                    ...values,
                    occurredAt: occurredAt.toISOString(),
                    ...(values.appointmentId ? {} : { appointmentId: undefined })
                })
            });
            form.reset();
            form.elements.namedItem('occurredAt').value = localDateTimeValue();
            await renderClientCommunications();
            show('Communication added to the client log.');
        } catch (error) {
            show(error.message, true);
        } finally {
            button.disabled = false;
        }
    });

    async function renderClientCommunications() {
        const target = document.getElementById('clientFileCommunications');
        target.replaceChildren();
        const { communications } = await api(`/api/v1/therapist/patients/${activeClient.id}/communications`);
        if (!communications.length) target.textContent = 'No communication entries have been logged.';
        for (const entry of communications) {
            const card = document.createElement('article');
            card.className = 'appointment-card';
            const heading = document.createElement('h3');
            heading.textContent = `${entry.channel.replace('_', ' ')} · ${entry.direction} · ${entry.status.replace('_', ' ')}`;
            const summary = document.createElement('p');
            summary.className = 'client-record-text';
            summary.textContent = entry.summary;
            const metadata = document.createElement('small');
            metadata.textContent = `${new Date(entry.occurredAt).toLocaleString()} · Logged by ${entry.author}`;
            card.append(heading, summary, metadata);
            target.append(card);
        }
    }

    function localDateTimeValue() {
        const now = new Date();
        return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }

    document.getElementById('downloadClientFile').addEventListener('click', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
            const [forms, appointments, notes, memos, communications, files, invoices] = await Promise.all([
                api(`/api/v1/therapist/patients/${activeClient.id}/forms`),
                api(`/api/v1/therapist/patients/${activeClient.id}/appointments`),
                api(`/api/v1/therapist/patients/${activeClient.id}/soap-notes`),
                api(`/api/v1/therapist/patients/${activeClient.id}/memos`),
                api(`/api/v1/therapist/patients/${activeClient.id}/communications`),
                api(`/api/v1/therapist/patients/${activeClient.id}/files`),
                api('/api/v1/therapist/invoices')
            ]);
            let totalBytes = 0;
            const fileContents = [];
            for (const file of files.files) {
                totalBytes += file.sizeBytes;
                if (totalBytes > 20 * 1024 * 1024) {
                    throw new Error('This client file exceeds the 20 MB download limit. Download uploads individually from the Uploads tab.');
                }
                fileContents.push({
                    ...file,
                    ...(await api(`/api/v1/therapist/patients/${activeClient.id}/files/${file.id}`))
                });
            }
            const bundle = {
                exportedAt: new Date().toISOString(),
                patient: activeClient,
                forms: forms.forms,
                appointments: appointments.appointments,
                treatmentNotes: notes.notes,
                memos: memos.memos,
                uploads: fileContents,
                communicationLog: communications.communications,
                invoices: invoices.invoices.filter(invoice => invoice.patientUserId === activeClient.id)
            };
            const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = `client-file-${activeClient.id}.json`;
            link.click();
            URL.revokeObjectURL(url);
            show('Client file export downloaded.');
        } catch (error) {
            show(error.message, true);
        } finally {
            button.disabled = false;
        }
    });

    document.getElementById('patientSearchForm').addEventListener('submit', async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const button = form.querySelector('button[type="submit"]');
        const results = document.getElementById('patientSearchResults');
        const appointments = document.getElementById('patientAppointments');
        button.disabled = true;
        results.replaceChildren();
        appointments.replaceChildren();
        try {
            const search = new FormData(form).get('search').trim();
            const { patients } = await api(`/api/v1/therapist/patients?search=${encodeURIComponent(search)}`);
            if (!patients.length) {
                results.textContent = 'No matching patients found.';
                return;
            }
            for (const patient of patients) {
                const card = document.createElement('article');
                card.className = 'appointment-card';
                const heading = document.createElement('h3');
                heading.textContent = patient.displayName;
                const details = document.createElement('p');
                details.textContent = `${patient.email}${patient.phone ? ` · ${patient.phone}` : ''} · ${patient.appointmentCount} appointment(s)`;
                card.append(heading, details, actionButton('View appointment history', async () => {
                    await loadPatientAppointments(patient, appointments);
                }));
                card.append(actionButton('View past SOAP notes', async () => {
                    await openPastSoapNotes(patient);
                }, true));
                card.append(actionButton('Open client file', async () => openClientFile(patient), true));
                results.append(card);
            }
            show(`${patients.length} patient(s) found.`);
        } catch (error) {
            show(error.message, true);
        } finally {
            button.disabled = false;
        }
    });

    async function loadPatientAppointments(patient, target) {
        target.replaceChildren();
        const heading = document.createElement('h3');
        heading.textContent = `Appointments for ${patient.displayName}`;
        target.append(heading);
        try {
            const { appointments } = await api(
                `/api/v1/therapist/patients/${encodeURIComponent(patient.id)}/appointments`
            );
            if (!appointments.length) {
                const empty = document.createElement('p');
                empty.textContent = 'No appointments are linked to this patient yet.';
                target.append(empty);
                return;
            }
            for (const appointment of appointments) {
                const card = document.createElement('article');
                card.className = 'appointment-card';
                const appointmentHeading = document.createElement('h4');
                appointmentHeading.textContent = appointment.service;
                const date = document.createElement('p');
                const [day, time] = appointment.startAt.split('T');
                date.textContent = `${day} ${time.slice(0, 5)} Eastern Time · ${appointment.durationMinutes} minutes · ${appointment.status}`;
                const noteStatus = document.createElement('p');
                noteStatus.textContent = appointment.noteStatus
                    ? `SOAP note: ${appointment.noteStatus}`
                    : 'SOAP note: not started';
                card.append(appointmentHeading, date, noteStatus);
                if (['confirmed', 'completed'].includes(appointment.status)) {
                    card.append(noteEditor(appointment.id, 'Add or edit SOAP note'));
                } else {
                    const unavailable = document.createElement('p');
                    unavailable.textContent = 'SOAP notes are available for confirmed or completed appointments.';
                    card.append(unavailable);
                }
                target.append(card);
            }
        } catch (error) {
            show(error.message, true);
        }
    }

    async function openPastSoapNotes(patient) {
        try {
            const [{ notes }, { appointments }] = await Promise.all([
                api(`/api/v1/therapist/patients/${encodeURIComponent(patient.id)}/soap-notes`),
                api(`/api/v1/therapist/patients/${encodeURIComponent(patient.id)}/appointments`)
            ]);
            if (!notes.length) {
                show('No SOAP notes are on file for this patient yet.');
                return;
            }

            const dialog = document.createElement('dialog');
            dialog.className = 'soap-history-dialog';
            const header = document.createElement('header');
            const title = document.createElement('h2');
            title.textContent = `Past SOAP notes · ${patient.displayName}`;
            title.id = `soap-history-title-${++soapEditorSequence}`;
            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'secondary-button';
            close.textContent = 'Close';
            close.addEventListener('click', () => dialog.close());
            header.append(title, close);

            const layout = document.createElement('div');
            layout.className = 'soap-history-layout';
            const sidebar = document.createElement('aside');
            const serviceFilter = document.createElement('select');
            serviceFilter.setAttribute('aria-label', 'Filter notes by service');
            const practitionerFilter = document.createElement('select');
            practitionerFilter.setAttribute('aria-label', 'Filter notes by practitioner');
            const noteList = document.createElement('div');
            noteList.className = 'soap-history-list';
            sidebar.append(serviceFilter, practitionerFilter, noteList);

            const content = document.createElement('section');
            content.className = 'soap-history-content';
            const selectedHeading = document.createElement('h3');
            const noteBody = document.createElement('div');
            const actionRow = document.createElement('div');
            actionRow.className = 'portal-actions';
            const targetSelect = document.createElement('select');
            targetSelect.setAttribute('aria-label', 'Appointment to duplicate note into');
            const eligibleAppointments = appointments.filter(item =>
                ['confirmed', 'completed'].includes(item.status)
            );
            targetSelect.add(new Option('Choose target appointment', ''));
            for (const appointment of eligibleAppointments) {
                targetSelect.add(new Option(
                    `${appointment.startAt.replace('T', ' ').slice(0, 16)} · ${appointment.service}`,
                    appointment.id
                ));
            }
            const duplicateButton = document.createElement('button');
            duplicateButton.type = 'button';
            duplicateButton.className = 'portal-button';
            duplicateButton.textContent = 'Duplicate note to appointment';
            const printButton = document.createElement('button');
            printButton.type = 'button';
            printButton.className = 'secondary-button';
            printButton.textContent = 'Print note';
            printButton.addEventListener('click', () => {
                dialog.classList.add('soap-print-dialog');
                window.addEventListener('afterprint', () => dialog.classList.remove('soap-print-dialog'), { once: true });
                window.print();
            });
            actionRow.append(targetSelect, duplicateButton, printButton);
            content.append(selectedHeading, noteBody, actionRow);
            layout.append(sidebar, content);
            dialog.append(header, layout);
            dialog.setAttribute('aria-labelledby', title.id);
            document.body.append(dialog);
            dialog.addEventListener('close', () => dialog.remove(), { once: true });

            const allServices = [...new Set(notes.map(note => note.service))].sort();
            const allPractitioners = [...new Set(notes.map(note => note.therapistName))].sort();
            serviceFilter.add(new Option('All services', ''));
            allServices.forEach(value => serviceFilter.add(new Option(value, value)));
            practitionerFilter.add(new Option('All practitioners', ''));
            allPractitioners.forEach(value => practitionerFilter.add(new Option(value, value)));

            let selectedNote = notes[0];
            function renderNoteList() {
                noteList.replaceChildren();
                const filtered = notes.filter(note =>
                    (!serviceFilter.value || note.service === serviceFilter.value)
                    && (!practitionerFilter.value || note.therapistName === practitionerFilter.value)
                );
                for (const note of filtered) {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = note === selectedNote ? 'soap-history-item selected' : 'soap-history-item';
                    button.textContent = `${note.appointmentAt.replace('T', ' ').slice(0, 16)} · ${note.service} · ${note.status}`;
                    button.addEventListener('click', () => {
                        selectedNote = note;
                        renderNoteList();
                        renderSelectedNote();
                    });
                    noteList.append(button);
                }
                if (!filtered.includes(selectedNote)) selectedNote = filtered[0] || null;
                renderSelectedNote();
            }

            function renderSelectedNote() {
                noteBody.replaceChildren();
                duplicateButton.disabled = !selectedNote || eligibleAppointments.length === 0;
                if (!selectedNote) {
                    selectedHeading.textContent = 'No notes match these filters.';
                    return;
                }
                selectedHeading.textContent =
                    `${selectedNote.service} · ${selectedNote.appointmentAt.replace('T', ' ').slice(0, 16)} · ${selectedNote.status}`;
                const tabs = [
                    ['Subjective', selectedNote.subjective],
                    ['Objective', selectedNote.objective],
                    ['Treatment', selectedNote.treatment],
                    ['Assessment', selectedNote.assessment],
                    ['Plan', selectedNote.plan],
                    ['Follow-up', selectedNote.followUp]
                ];
                for (const [label, value] of tabs) {
                    if (!value) continue;
                    const section = document.createElement('section');
                    const heading = document.createElement('h4');
                    heading.textContent = label;
                    const text = document.createElement('p');
                    text.textContent = value;
                    section.append(heading, text);
                    noteBody.append(section);
                }
                const details = document.createElement('p');
                details.textContent = `Template: ${templateLabel(selectedNote.templateId)} · Practitioner: ${selectedNote.therapistName}`;
                noteBody.prepend(details);
            }

            serviceFilter.addEventListener('change', renderNoteList);
            practitionerFilter.addEventListener('change', renderNoteList);
            duplicateButton.addEventListener('click', async () => {
                if (!selectedNote || !targetSelect.value) {
                    show('Select a past note and a target appointment.', true);
                    return;
                }
                try {
                    const targetId = targetSelect.value;
                    const { note: existing } = await api(`/api/v1/therapist/appointments/${targetId}/soap`);
                    if (existing?.status === 'signed') {
                        throw new Error('The target note is signed and cannot be replaced. Add an amendment instead.');
                    }
                    if (existing && !confirm('Replace the current draft with a copy of this past note?')) return;
                    const payload = {
                        mode: selectedNote.mode,
                        templateId: selectedNote.templateId || 'massage_soap',
                        subjective: selectedNote.subjective || '',
                        objective: selectedNote.objective || '',
                        treatment: selectedNote.treatment || '',
                        assessment: selectedNote.assessment || '',
                        plan: selectedNote.plan || '',
                        followUp: selectedNote.followUp || '',
                        techniques: selectedNote.techniques || [],
                        pressure: selectedNote.pressure || '',
                        areasTreated: selectedNote.areasTreated || [],
                        bodyMap: selectedNote.bodyMap || []
                    };
                    await api(`/api/v1/therapist/appointments/${targetId}/soap`, {
                        method: 'PUT',
                        body: JSON.stringify(payload)
                    });
                    dialog.close();
                    show('Past note copied into a new draft. Review and save it before signing.');
                    await loadPatientAppointments(patient, document.getElementById('patientAppointments'));
                } catch (error) {
                    show(error.message, true);
                }
            });
            renderNoteList();
            dialog.showModal();
        } catch (error) {
            show(error.message, true);
        }
    }

    function templateLabel(id) {
        return soapTemplates.find(([templateId]) => templateId === id)?.[1] || 'Massage SOAP note';
    }

    function renderAppointment(appointment) {
        const card = document.createElement('article');
        card.className = 'appointment-card';
        const title = document.createElement('h3');
        title.textContent = `${appointment.patientName} · ${appointment.service}`;
        const detail = document.createElement('p');
        const [date, time] = appointment.startAt.split('T');
        detail.textContent = `${date} ${time.slice(0, 5)} Eastern Time · ${appointment.durationMinutes} minutes · ${appointment.status}`;
        const contact = document.createElement('p');
        contact.textContent = `${appointment.patientEmail} · ${appointment.patientPhone}`;
        card.append(title, detail, contact);

        if (appointment.status === 'pending') {
            card.append(actionButton('Approve', async () => {
                const result = await api(`/api/v1/staff/appointment-requests/${appointment.id}`, {
                    method: 'PATCH', body: JSON.stringify({ status: 'confirmed' })
                });
                show(`Request approved. Patient notification: ${result.notificationStatus}.`);
                await loadDashboard();
            }));
            card.append(actionButton('Reject', async () => {
                const result = await api(`/api/v1/staff/appointment-requests/${appointment.id}`, {
                    method: 'PATCH', body: JSON.stringify({ status: 'rejected' })
                });
                show(`Request rejected. Patient notification: ${result.notificationStatus}.`);
                await loadDashboard();
            }, true));
        }

        if (appointment.patientUserId && ['confirmed', 'completed'].includes(appointment.status)) {
            const recordActions = document.createElement('div');
            recordActions.className = 'portal-actions';
            if (appointment.intakeComplete) {
                recordActions.append(actionButton('View intake', async () => {
                    const { intake } = await api(`/api/v1/therapist/appointments/${appointment.id}/intake`);
                    showRecord('Patient intake', intake);
                }));
                            if (appointment.intakePdfAvailable) {
                                    recordActions.append(actionButton('Download intake PDF', () => downloadIntakePdf(appointment.id)));
                            }
            }
            if (appointment.consentComplete) {
                recordActions.append(actionButton('View consent', async () => {
                    const { consent } = await api(`/api/v1/therapist/appointments/${appointment.id}/consent`);
                    showRecord('Treatment consent', consent);
                }));
            }
            if (appointment.status === 'confirmed' && appointment.intakeComplete && appointment.consentComplete) {
                recordActions.append(actionButton('Mark treatment completed', async () => {
                    await api(`/api/v1/therapist/appointments/${appointment.id}/complete`, { method: 'POST' });
                    show('Appointment marked completed.');
                    await loadDashboard();
                }));
            }
            if (['confirmed', 'completed'].includes(appointment.status)) {
                recordActions.append(noteEditor(appointment.id, 'Add or edit SOAP note'));
            }
            if (appointment.status === 'completed') {
                if (appointment.invoiceStatus) {
                    const invoiceStatus = document.createElement('span');
                    invoiceStatus.textContent = `Invoice: ${appointment.invoiceStatus}`;
                    recordActions.append(invoiceStatus);
                } else {
                    recordActions.append(actionButton('Create invoice', () => {
                        location.href = `invoice.html?appointmentId=${encodeURIComponent(appointment.id)}`;
                    }));
                }
            }
            card.append(recordActions);
        }
        return card;
    }

    function actionButton(label, action, secondary = false) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = secondary ? 'secondary-button' : 'portal-button';
        button.textContent = label;
        button.addEventListener('click', async () => {
            button.disabled = true;
            try { await action(); } catch (error) { show(error.message, true); }
            finally { button.disabled = false; }
        });
        return button;
    }

    function showRecord(title, data) {
        const dialog = document.createElement('dialog');
        dialog.className = 'portal-card';
        const heading = document.createElement('h2');
        heading.textContent = title;
        const content = document.createElement('pre');
        content.className = 'data-view';
        content.textContent = JSON.stringify(data, null, 2);
        const close = actionButton('Close', () => dialog.close(), true);
        dialog.append(heading, content, close);
        document.body.append(dialog);
        dialog.showModal();
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
    }

    function formatSoapText(note) {
        return [
            ['Template', templateLabel(note.templateId)],
            ['Subjective', note.subjective],
            ['Objective', note.objective],
            ['Treatment', note.treatment],
            ['Assessment', note.assessment],
            ['Plan', note.plan],
            ['Follow-up', note.followUp],
            ['Techniques', (note.techniques || []).join(', ')],
            ['Pressure / tolerance', note.pressure],
            ['Areas assessed', (note.areasTreated || []).join(', ')],
            ['Body map findings', (note.bodyMap || []).map(item => `${item.area}: ${item.finding}`).join('\n')]
        ].filter(([, value]) => value).map(([label, value]) => `${label}\n${value}`).join('\n\n');
    }

    async function showSoapVersionHistory(appointmentId, { canRestore, restore }) {
        try {
            const { versions } = await api(`/api/v1/therapist/appointments/${appointmentId}/soap/versions`);
            const dialog = document.createElement('dialog');
            dialog.className = 'soap-history-dialog soap-version-dialog';
            const header = document.createElement('header');
            const title = document.createElement('h2');
            title.textContent = 'SOAP note version history';
            title.id = `soap-version-history-title-${++soapEditorSequence}`;
            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'secondary-button';
            close.textContent = 'Close';
            close.addEventListener('click', () => dialog.close());
            header.append(title, close);

            const versionList = document.createElement('div');
            versionList.className = 'soap-history-list';
            const detail = document.createElement('pre');
            detail.className = 'data-view';
            const restoreButton = document.createElement('button');
            restoreButton.type = 'button';
            restoreButton.className = 'portal-button';
            restoreButton.textContent = 'Load version into editor';
            restoreButton.disabled = true;
            let selected;
            const renderSelected = () => {
                detail.textContent = selected
                    ? `Version ${selected.version} · ${selected.status} · ${selected.createdAt} · ${selected.author}\n\n${formatSoapText(selected)}`
                    : 'No saved versions are available.';
                restoreButton.disabled = !selected || !canRestore();
            };
            for (const version of versions) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'soap-history-item';
                button.textContent = `Version ${version.version} · ${version.status} · ${version.createdAt}`;
                button.addEventListener('click', () => {
                    selected = version;
                    versionList.querySelectorAll('.soap-history-item').forEach(item => item.classList.remove('selected'));
                    button.classList.add('selected');
                    renderSelected();
                });
                versionList.append(button);
            }
            if (versions.length) {
                selected = versions[0];
                versionList.querySelector('.soap-history-item').classList.add('selected');
            }
            restoreButton.addEventListener('click', () => {
                if (!selected || !canRestore()) return;
                restore(selected);
                dialog.close();
            });
            const body = document.createElement('div');
            body.className = 'soap-version-layout';
            body.append(versionList, detail);
            dialog.append(header, body, restoreButton);
            dialog.setAttribute('aria-labelledby', title.id);
            document.body.append(dialog);
            dialog.addEventListener('close', () => dialog.remove(), { once: true });
            renderSelected();
            dialog.showModal();
        } catch (error) {
            show(error.message, true);
        }
    }

    function noteEditor(appointmentId, label = 'Quick / Advanced SOAP note') {
        const editorId = `soap-editor-${++soapEditorSequence}`;
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = label;
        details.append(summary);
        let noteLoaded = false;
        let currentNoteStatus = null;
        const toolbar = document.createElement('div');
        toolbar.className = 'portal-actions soap-toolbar';
        const historyButton = document.createElement('button');
        historyButton.type = 'button';
        historyButton.className = 'secondary-button';
        historyButton.textContent = 'Version history';
        const printButton = document.createElement('button');
        printButton.type = 'button';
        printButton.className = 'secondary-button';
        printButton.textContent = 'Print';
        toolbar.append(historyButton, printButton);
        const intakeReference = document.createElement('details');
        intakeReference.className = 'soap-intake-reference';
        const intakeReferenceTitle = document.createElement('summary');
        intakeReferenceTitle.textContent = 'Health intake reference';
        const intakeReferenceText = document.createElement('pre');
        intakeReferenceText.className = 'data-view';
        const useIntakeButton = document.createElement('button');
        useIntakeButton.type = 'button';
        useIntakeButton.className = 'secondary-button';
        useIntakeButton.textContent = 'Add intake summary to Subjective';
        intakeReference.append(intakeReferenceTitle, intakeReferenceText, useIntakeButton);
        let intakeSummaryText = '';
        let intakeReferenceLoaded = false;
        const form = document.createElement('form');
        form.className = 'soap-form';
        form.innerHTML = `
            <label>Note template
              <select name="templateId">
                ${soapTemplates.map(([id, name]) => `<option value="${id}">${name}</option>`).join('')}
              </select>
            </label>
            <p class="soap-template-guide" data-template-guide></p>
            <label>SOAP format
              <select name="mode"><option value="quick">Quick SOAP</option><option value="advanced">Advanced SOAP</option></select>
            </label>
            <div class="soap-tablist" role="tablist" aria-label="SOAP note sections">
              <button type="button" id="${editorId}-tab-subjective" role="tab" aria-controls="${editorId}-panel-subjective" aria-selected="true" data-soap-tab="subjective">Subjective</button>
              <button type="button" id="${editorId}-tab-objective" role="tab" aria-controls="${editorId}-panel-objective" aria-selected="false" data-soap-tab="objective">Objective</button>
              <button type="button" id="${editorId}-tab-treatment" role="tab" aria-controls="${editorId}-panel-treatment" aria-selected="false" data-soap-tab="treatment">Treatment</button>
              <button type="button" id="${editorId}-tab-assessment" role="tab" aria-controls="${editorId}-panel-assessment" aria-selected="false" data-soap-tab="assessment">Assessment</button>
              <button type="button" id="${editorId}-tab-plan" role="tab" aria-controls="${editorId}-panel-plan" aria-selected="false" data-soap-tab="plan">Plan</button>
              <button type="button" id="${editorId}-tab-attachments" role="tab" aria-controls="${editorId}-panel-attachments" aria-selected="false" data-soap-tab="attachments">Attachments</button>
            </div>
            <section class="soap-panel" id="${editorId}-panel-subjective" role="tabpanel" aria-labelledby="${editorId}-tab-subjective" data-soap-panel="subjective">
              <label>Subjective<textarea name="subjective" maxlength="10000" placeholder="Client's reason for visit, symptoms, and reported changes"></textarea></label>
            </section>
            <section class="soap-panel" id="${editorId}-panel-objective" role="tabpanel" aria-labelledby="${editorId}-tab-objective" data-soap-panel="objective" hidden>
              <label>Objective<textarea name="objective" maxlength="10000" placeholder="Relevant observable or measurable findings"></textarea></label>
              <label>Areas assessed (comma separated)<input name="areasTreated" maxlength="2000"></label>
              <label>Body map findings (area: finding, one per line)<textarea name="bodyMap" maxlength="5000"></textarea></label>
            </section>
            <section class="soap-panel" id="${editorId}-panel-treatment" role="tabpanel" aria-labelledby="${editorId}-tab-treatment" data-soap-panel="treatment" hidden>
              <label>Treatment provided<textarea name="treatment" maxlength="10000" placeholder="Interventions and client response"></textarea></label>
              <label>Techniques (comma separated)<input name="techniques" maxlength="2000"></label>
              <label>Pressure / tolerance<input name="pressure" maxlength="100"></label>
            </section>
            <section class="soap-panel" id="${editorId}-panel-assessment" role="tabpanel" aria-labelledby="${editorId}-tab-assessment" data-soap-panel="assessment" hidden>
              <label>Assessment<textarea name="assessment" maxlength="10000" placeholder="Clinical impression and response to treatment"></textarea></label>
            </section>
            <section class="soap-panel" id="${editorId}-panel-plan" role="tabpanel" aria-labelledby="${editorId}-tab-plan" data-soap-panel="plan" hidden>
              <label>Plan<textarea name="plan" maxlength="10000" placeholder="Home care, recommendations, and next visit plan"></textarea></label>
              <label>Follow-up<textarea name="followUp" maxlength="4000"></textarea></label>
            </section>
            <section class="soap-panel" id="${editorId}-panel-attachments" role="tabpanel" aria-labelledby="${editorId}-tab-attachments" data-soap-panel="attachments" hidden>
              <p>Client documents are managed from Client file &gt; Uploads. Uploads are stored on the client file and are not linked to this SOAP note.</p>
            </section>
            <div class="soap-finalize">
              <label><input type="checkbox" data-finalize-confirm> I have reviewed this note and want to finalize it.</label>
              <button type="button" class="secondary-button" data-sign disabled>Finalize and sign</button>
            </div>
            <div class="portal-actions">
              <button type="submit">Save</button>
              <button type="button" class="secondary-button" data-save-close>Save and close</button>
            </div>`;
        const noteStatus = document.createElement('p');
        noteStatus.setAttribute('role', 'status');
        const savedNoteView = document.createElement('pre');
        savedNoteView.className = 'data-view';
        const amendmentForm = document.createElement('form');
        amendmentForm.className = 'portal-form';
        amendmentForm.hidden = true;
        amendmentForm.innerHTML = `
            <h4>Append a signed-note amendment</h4>
            <label>Reason<textarea name="reason" required minlength="5" maxlength="500"></textarea></label>
            <label>Correction<textarea name="correction" required maxlength="10000"></textarea></label>
            <button type="submit">Save amendment</button>`;
        const amendmentsView = document.createElement('pre');
        amendmentsView.className = 'data-view';
        details.append(toolbar, intakeReference, noteStatus, form, savedNoteView, amendmentForm, amendmentsView);

        async function loadIntakeReference() {
            if (intakeReferenceLoaded) return;
            intakeReferenceLoaded = true;
            try {
                const { intake } = await api(`/api/v1/therapist/appointments/${appointmentId}/intake`);
                const answers = intake.answers || intake;
                const { signature, ...reviewAnswers } = answers;
                intakeReferenceText.textContent = JSON.stringify(reviewAnswers, null, 2)
                    + (signature ? '\n\nPatient signature is stored with the signed intake.' : '');
                const summaryParts = [
                    ['Medications', answers.meds],
                    ['Previous illnesses / operations', answers.illnesses],
                    ['Allergies', answers.allergies],
                    ['Other medical conditions', answers.otherConditions],
                    ['Areas of focus / pain', answers.markedAreas]
                ].filter(([, value]) => typeof value === 'string' && value.trim())
                    .map(([label, value]) => `${label}: ${value.trim()}`);
                const reportedConditions = Object.entries(answers)
                    .filter(([key, value]) => key.startsWith('c_') && value === true)
                    .map(([key]) => key.slice(2).replaceAll('_', ' '));
                if (reportedConditions.length) summaryParts.push(`Reported conditions: ${reportedConditions.join(', ')}`);
                intakeSummaryText = summaryParts.join('\n');
                if (!intakeSummaryText) intakeSummaryText = 'No health-history details were provided.';
                const subjective = form.elements.namedItem('subjective');
                if (!currentNoteStatus && !subjective.value.trim()
                    && intakeSummaryText !== 'No health-history details were provided.') {
                    subjective.value = intakeSummaryText;
                    noteStatus.textContent = 'Health intake summary prefilled in Subjective. Review and edit before saving.';
                }
            } catch (error) {
                if (error.message.includes('not found')) {
                    intakeReferenceText.textContent = 'No health intake is on file.';
                    return;
                }
                intakeReferenceText.textContent = error.message;
                intakeReferenceText.classList.add('error');
            }
        }

        useIntakeButton.addEventListener('click', async () => {
            await loadIntakeReference();
            if (!intakeSummaryText) return;
            const subjective = form.elements.namedItem('subjective');
            subjective.value = [subjective.value.trim(), intakeSummaryText].filter(Boolean).join('\n\n');
            setActiveTab('subjective');
            form.hidden = false;
        });

        function setActiveTab(tabId) {
            form.querySelectorAll('[data-soap-tab]').forEach(button => {
                const active = button.dataset.soapTab === tabId;
                button.setAttribute('aria-selected', String(active));
                button.tabIndex = active ? 0 : -1;
            });
            form.querySelectorAll('[data-soap-panel]').forEach(panel => {
                panel.hidden = panel.dataset.soapPanel !== tabId;
            });
        }

        function applyNoteToForm(note) {
            for (const name of [
                'templateId', 'mode', 'subjective', 'objective', 'treatment',
                'assessment', 'plan', 'followUp', 'pressure'
            ]) {
                if (note[name] !== undefined && form.elements.namedItem(name)) {
                    form.elements.namedItem(name).value = note[name];
                }
            }
            form.elements.namedItem('techniques').value = (note.techniques || []).join(', ');
            form.elements.namedItem('areasTreated').value = (note.areasTreated || []).join(', ');
            form.elements.namedItem('bodyMap').value = (note.bodyMap || [])
                .map(item => `${item.area}: ${item.finding}`).join('\n');
            updateTemplateGuide();
        }

        function updateTemplateGuide() {
            const selected = soapTemplates.find(([id]) => id === form.elements.namedItem('templateId').value);
            form.querySelector('[data-template-guide]').textContent = selected?.[2] || '';
        }

        async function loadSavedNote() {
            try {
                const { note } = await api(`/api/v1/therapist/appointments/${appointmentId}/soap`);
                if (!note) {
                    currentNoteStatus = null;
                    noteStatus.textContent = 'No draft or signed note exists yet.';
                    return;
                }
                currentNoteStatus = note.status;
                if (note.status === 'signed') {
                    form.hidden = true;
                    savedNoteView.textContent = `Signed ${note.signedAt}\n\n${formatSoapText(note)}`;
                    amendmentForm.hidden = false;
                    const { amendments } = await api(
                        `/api/v1/therapist/appointments/${appointmentId}/soap/amendments`
                    );
                    amendmentsView.textContent = amendments.length
                        ? `Amendments\n${JSON.stringify(amendments, null, 2)}`
                        : 'No amendments.';
                    noteStatus.textContent = 'Signed notes are immutable. Use an amendment to document a correction.';
                    return;
                }
                applyNoteToForm(note);
                form.hidden = false;
                form.querySelector('[data-sign]').disabled = !form.querySelector('[data-finalize-confirm]').checked;
                noteStatus.textContent = 'Existing draft loaded. Review it before signing.';
            } catch (error) {
                noteStatus.textContent = error.message;
                noteStatus.classList.add('error');
            }
        }

        async function saveDraft(closeAfterSave = false) {
            if (currentNoteStatus === 'signed') {
                show('Signed notes are immutable. Use an amendment to document a correction.', true);
                return;
            }
            const values = Object.fromEntries(new FormData(form));
            const saveButtons = form.querySelectorAll('button[type="submit"], [data-save-close]');
            saveButtons.forEach(button => { button.disabled = true; });
            try {
                const result = await api(`/api/v1/therapist/appointments/${appointmentId}/soap`, {
                    method: 'PUT',
                    body: JSON.stringify({
                        templateId: values.templateId,
                        mode: values.mode,
                        subjective: values.subjective,
                        objective: values.objective,
                        treatment: values.treatment,
                        assessment: values.assessment,
                        plan: values.plan,
                        followUp: values.followUp,
                        techniques: split(values.techniques),
                        pressure: values.pressure,
                        areasTreated: split(values.areasTreated),
                        bodyMap: values.bodyMap.split('\n').filter(Boolean).map(line => {
                            const [area, ...finding] = line.split(':');
                            return { area: area.trim(), finding: finding.join(':').trim() };
                        }).filter(item => item.area && item.finding)
                    })
                });
                currentNoteStatus = 'draft';
                form.querySelector('[data-sign]').disabled = !form.querySelector('[data-finalize-confirm]').checked;
                noteStatus.textContent = `Draft saved as version ${result.version}. Review it, then finalize when ready.`;
                show(`SOAP draft saved (version ${result.version}).`);
                if (closeAfterSave) details.open = false;
            } catch (error) {
                show(error.message, true);
            } finally {
                saveButtons.forEach(button => { button.disabled = false; });
            }
        }

        form.addEventListener('submit', event => {
            event.preventDefault();
            void saveDraft();
        });
        form.querySelector('[data-save-close]').addEventListener('click', () => {
            void saveDraft(true);
        });
        form.elements.namedItem('templateId').addEventListener('change', updateTemplateGuide);
        form.querySelectorAll('[data-soap-tab]').forEach(button => {
            button.tabIndex = button.getAttribute('aria-selected') === 'true' ? 0 : -1;
            button.addEventListener('click', () => setActiveTab(button.dataset.soapTab));
            button.addEventListener('keydown', event => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const tabs = [...form.querySelectorAll('[data-soap-tab]')];
                const current = tabs.indexOf(button);
                const next = event.key === 'Home' ? 0
                    : event.key === 'End' ? tabs.length - 1
                        : (current + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length;
                tabs[next].focus();
                setActiveTab(tabs[next].dataset.soapTab);
            });
        });
        form.querySelector('[data-finalize-confirm]').addEventListener('change', event => {
            form.querySelector('[data-sign]').disabled = !event.currentTarget.checked || currentNoteStatus !== 'draft';
        });
        form.querySelector('[data-sign]').addEventListener('click', async event => {
            if (!form.querySelector('[data-finalize-confirm]').checked
                || !confirm('Finalize this SOAP note? A signed note cannot be edited; later corrections must be added as amendments.')) {
                return;
            }
            event.currentTarget.disabled = true;
            try {
                await api(`/api/v1/therapist/appointments/${appointmentId}/soap/sign`, { method: 'POST' });
                currentNoteStatus = 'signed';
                show('SOAP note signed. It is now immutable; corrections require an amendment.');
                await loadSavedNote();
                await loadDashboard();
            } catch (error) {
                show(error.message, true);
                event.currentTarget.disabled = false;
            }
        });
        historyButton.addEventListener('click', async () => {
            await showSoapVersionHistory(appointmentId, {
                canRestore: () => currentNoteStatus !== 'signed',
                restore: note => {
                    applyNoteToForm(note);
                    form.hidden = false;
                    details.open = true;
                    noteStatus.textContent = 'Historical version loaded into the editor; save to create a new version.';
                }
            });
        });
        printButton.addEventListener('click', () => {
            const activeTab = form.querySelector('[aria-selected="true"]')?.dataset.soapTab || 'subjective';
            details.classList.add('soap-print-target');
            form.querySelectorAll('[data-soap-panel]').forEach(panel => { panel.hidden = false; });
            window.addEventListener('afterprint', () => {
                details.classList.remove('soap-print-target');
                setActiveTab(activeTab);
            }, { once: true });
            window.print();
        });
        form.elements.namedItem('templateId').dispatchEvent(new Event('change'));
        amendmentForm.addEventListener('submit', async event => {
            event.preventDefault();
            const button = amendmentForm.querySelector('button');
            button.disabled = true;
            try {
                const values = Object.fromEntries(new FormData(amendmentForm));
                await api(`/api/v1/therapist/appointments/${appointmentId}/soap/amendments`, {
                    method: 'POST',
                    body: JSON.stringify({
                        reason: values.reason,
                        content: { correction: values.correction }
                    })
                });
                amendmentForm.reset();
                await loadSavedNote();
                show('SOAP amendment appended to the signed note.');
            } catch (error) {
                show(error.message, true);
            } finally {
                button.disabled = false;
            }
        });
        details.addEventListener('toggle', () => {
            if (details.open && !noteLoaded) {
                noteLoaded = true;
                void loadSavedNote();
                void loadIntakeReference();
            }
        });
        return details;
    }

    function split(value = '') {
        return value.split(',').map(part => part.trim()).filter(Boolean);
    }

    async function loadInvoices() {
        const { invoices } = await api('/api/v1/therapist/invoices');
        const list = document.getElementById('invoiceList');
        list.replaceChildren();
        if (!invoices.length) list.textContent = 'No invoices yet.';
        for (const invoice of invoices) {
            const card = document.createElement('article');
            card.className = 'invoice-card';
            const detail = document.createElement('p');
            const balance = Number(invoice.amountCents) - Number(invoice.paidCents);
            detail.textContent = `${invoice.patient} · ${invoice.service} · ${formatInvoiceDate(invoice.serviceDate, true)} · Paid $${(Number(invoice.paidCents) / 100).toFixed(2)} / $${(Number(invoice.amountCents) / 100).toFixed(2)} CAD`;
            card.append(detail);
            card.append(actionButton('Open invoice template', () => {
                location.href = `invoice.html?invoiceId=${encodeURIComponent(invoice.id)}`;
            }, true));
            const detailsPanel = document.createElement('section');
            detailsPanel.className = 'invoice-details';
            detailsPanel.hidden = true;
            const detailsButton = actionButton('View invoice details', async () => {
                if (detailsPanel.hidden) {
                    detailsButton.disabled = true;
                    try {
                        const data = await api(`/api/v1/therapist/invoices/${invoice.id}`);
                        renderInvoiceDetails(detailsPanel, data);
                        detailsPanel.hidden = false;
                        detailsButton.textContent = 'Hide invoice details';
                        detailsButton.setAttribute('aria-expanded', 'true');
                    } finally {
                        detailsButton.disabled = false;
                    }
                } else {
                    detailsPanel.hidden = true;
                    detailsButton.textContent = 'View invoice details';
                    detailsButton.setAttribute('aria-expanded', 'false');
                }
            }, true);
            detailsButton.setAttribute('aria-expanded', 'false');
            card.append(detailsButton, detailsPanel);
            if (balance > 0) card.append(actionButton('Record payment', async () => {
                const amount = prompt(`Outstanding $${(balance / 100).toFixed(2)}. Payment amount in CAD:`);
                if (amount === null) return;
                const cents = Math.round(Number(amount) * 100);
                if (!Number.isInteger(cents) || cents < 1) throw new Error('Enter a valid amount.');
                const receiptWindow = window.open('about:blank', '_blank');
                try {
                    const { receiptId, receiptNumber, notificationStatus } = await api(`/api/v1/therapist/invoices/${invoice.id}/payments`, {
                        method: 'POST',
                        body: JSON.stringify({
                            method: 'etransfer',
                            amountCents: cents,
                            receivedAt: new Date().toISOString()
                        })
                    });
                    if (receiptWindow) {
                        receiptWindow.location.href = `invoice.html?receiptId=${encodeURIComponent(receiptId)}`;
                    }
                    show(`Payment recorded. Receipt ${receiptNumber} is available. Patient notification: ${notificationStatus}.`);
                    await loadInvoices();
                } catch (error) {
                    if (receiptWindow) receiptWindow.close();
                    throw error;
                }
            }));
            list.append(card);
        }
    }

    function renderInvoiceDetails(target, data) {
        target.replaceChildren();
        const { invoice, payments, refunds } = data;
        const details = document.createElement('dl');
        const balance = Number(invoice.amountCents)
            - payments.reduce((total, payment) => total + Number(payment.amountCents), 0)
            + refunds.reduce((total, refund) => total + Number(refund.amountCents), 0);
        const fields = [
            ['Invoice ID', invoice.id],
            ['Status', invoice.status],
            ['Client', `${invoice.patient} · ${invoice.patientEmail}${invoice.patientPhone ? ` · ${invoice.patientPhone}` : ''}`],
            ['Therapist', invoice.therapist],
            ['Service', invoice.service],
            ['Service date', formatInvoiceDate(invoice.serviceDate, true)],
            ['Appointment', `${formatInvoiceDate(invoice.appointmentStartAt)} · ${invoice.durationMinutes} minutes`],
            ['Therapist registration', invoice.therapistRegistration],
            ['Invoice total', formatMoney(invoice.amountCents, invoice.currency)],
            ['Amount paid', formatMoney(payments.reduce((total, payment) => total + Number(payment.amountCents), 0), invoice.currency)],
            ['Amount refunded', formatMoney(refunds.reduce((total, refund) => total + Number(refund.amountCents), 0), invoice.currency)],
            ['Balance due', formatMoney(balance, invoice.currency)],
            ['Created', formatInvoiceDate(invoice.createdAt)]
        ];
        for (const [label, value] of fields) {
            const term = document.createElement('dt');
            term.textContent = label;
            const description = document.createElement('dd');
            description.textContent = value || 'Not provided';
            details.append(term, description);
        }
        target.append(details);

        const paymentsHeading = document.createElement('h3');
        paymentsHeading.textContent = 'Payments';
        target.append(paymentsHeading);
        if (!payments.length) {
            const empty = document.createElement('p');
            empty.textContent = 'No payments recorded.';
            target.append(empty);
        }
        for (const payment of payments) {
            const row = document.createElement('article');
            row.className = 'invoice-transaction';
            const paymentDetail = document.createElement('p');
            paymentDetail.textContent = `${formatMoney(payment.amountCents, invoice.currency)} · ${payment.method} · ${formatInvoiceDate(payment.receivedAt)}${payment.reference ? ` · Reference: ${payment.reference}` : ''}`;
            row.append(paymentDetail);
            if (payment.receiptNumber) {
                const receiptDetail = document.createElement('p');
                receiptDetail.textContent = `Receipt ${payment.receiptNumber} · issued ${formatInvoiceDate(payment.receiptIssuedAt)}`;
                row.append(receiptDetail, actionButton('Download receipt PDF', () => downloadReceipt(payment.receiptId), true));
            }
            target.append(row);
        }

        const refundsHeading = document.createElement('h3');
        refundsHeading.textContent = 'Refunds';
        target.append(refundsHeading);
        if (!refunds.length) {
            const empty = document.createElement('p');
            empty.textContent = 'No refunds recorded.';
            target.append(empty);
        }
        for (const refund of refunds) {
            const row = document.createElement('article');
            row.className = 'invoice-transaction';
            row.textContent = `${formatMoney(refund.amountCents, invoice.currency)} · ${formatInvoiceDate(refund.refundedAt)} · ${refund.reason}`;
            target.append(row);
        }
    }

    function formatMoney(amountCents, currency = 'CAD') {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency.trim() })
            .format(Number(amountCents) / 100);
    }

    function formatInvoiceDate(value, dateOnly = false) {
        if (!value) return 'Not provided';
        if (dateOnly) {
            const [year, month, day] = String(value).slice(0, 10).split('-').map(Number);
            if (year && month && day) return new Date(year, month - 1, day).toLocaleDateString();
        }
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
    }

    function downloadReceipt(id) {
        window.open(`invoice.html?receiptId=${encodeURIComponent(id)}`, '_blank', 'noopener');
    }

    async function loadCalendar() {
        const { connected, calendars, selectedCalendarIds, appointmentCalendarId } =
            await api('/api/v1/staff/calendar');
        const choices = document.getElementById('calendarChoices');
        const output = document.getElementById('appointmentCalendar');
        choices.replaceChildren();
        output.replaceChildren(new Option('Select dedicated clinic calendar', ''));
        if (!connected) {
            choices.textContent = 'Google Calendar is not connected.';
            return;
        }
        for (const calendar of calendars) {
            const label = document.createElement('label');
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = calendar.id;
            checkbox.checked = selectedCalendarIds.includes(calendar.id);
            label.append(checkbox, document.createTextNode(` ${calendar.summary}${calendar.primary ? ' (primary)' : ''}`));
            choices.append(label);
            if (['owner', 'writer'].includes(calendar.accessRole)) {
                output.add(new Option(calendar.summary, calendar.id));
            }
        }
        output.value = appointmentCalendarId || '';
    }

    document.getElementById('calendarConnect').addEventListener('click', async () => {
        try {
            const { authorizationUrl } = await api('/api/v1/staff/calendar/connect');
            location.href = authorizationUrl;
        } catch (error) { show(error.message, true); }
    });

    document.getElementById('calendarSave').addEventListener('click', async () => {
        try {
            const selectedCalendarIds = [...document.querySelectorAll('#calendarChoices input:checked')].map(input => input.value);
            const appointmentCalendarId = document.getElementById('appointmentCalendar').value;
            await api('/api/v1/staff/calendar', {
                method: 'PUT',
                body: JSON.stringify({ selectedCalendarIds, appointmentCalendarId })
            });
            show('Calendar settings saved.');
        } catch (error) { show(error.message, true); }
    });

    document.getElementById('refreshDashboard').addEventListener('click', loadDashboard);
    document.getElementById('appointmentFilterForm').addEventListener('submit', event => {
        event.preventDefault();
        loadDashboard();
    });
    document.getElementById('clearAppointmentFilter').addEventListener('click', () => {
        document.getElementById('appointmentFilterForm').reset();
        loadDashboard();
    });
    document.getElementById('refreshInvoices').addEventListener('click', () => loadInvoices().catch(error => show(error.message, true)));
    document.getElementById('therapistLogout').addEventListener('click', async () => {
        try { await api('/api/v1/auth/logout', { method: 'POST' }); location.reload(); }
        catch (error) { show(error.message, true); }
    });

    const token = new URLSearchParams(location.hash.slice(1)).get('verify');
    const initialize = async () => {
        if (token) {
            history.replaceState(null, '', `${location.pathname}${location.search}`);
            await api('/api/v1/auth/verify', { method: 'POST', body: JSON.stringify({ token }) });
        }
        const { user } = await api('/api/v1/auth/me');
        if (!['therapist', 'admin'].includes(user.role)) throw new Error('This page is for therapist and administrator accounts.');
        currentUser = user;
        login.hidden = true;
        application.hidden = false;
        show('Signed in.');
        document.getElementById('therapistGreeting').textContent = `Welcome, ${user.displayName}`;
        await Promise.all([
            loadDashboard(),
            loadCalendar().catch(error => show(error.message, true)),
            loadClientDirectory().catch(error => show(error.message, true))
        ]);
    };
    initialize().catch(error => {
        if (token) {
            show('Sign-in link could not establish a session. Request a fresh link and open it once.', true);
        } else if (!error.message.includes('Sign in is required')) {
            show(error.message, true);
        }
    });
})();
