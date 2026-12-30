(() => {
    const API = location.hostname === 'localhost'
        ? 'http://localhost:3000'
        : location.hostname === '127.0.0.1'
            ? 'http://127.0.0.1:3000'
            : 'https://api.eringlenwellness.ca';
    const status = document.getElementById('portalStatus');
    const authPanel = document.getElementById('authPanel');
    const patientPanel = document.getElementById('patientPanel');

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
        const body = response.headers.get('content-type')?.includes('application/json')
            ? await response.json()
            : null;
        if (!response.ok) throw new Error(body?.error || `Request failed (${response.status})`);
        return body;
    }

    async function submitForm(form, path, transform = values => values) {
        form.addEventListener('submit', async event => {
            event.preventDefault();
            const button = form.querySelector('button[type="submit"]');
            button.disabled = true;
            try {
                const values = Object.fromEntries(new FormData(form));
                const result = await api(path, {
                    method: 'POST',
                    body: JSON.stringify(transform(values))
                });
                form.reset();
                show(result.message || 'Check your email for the next step.');
            } catch (error) {
                show(error.message, true);
            } finally {
                button.disabled = false;
            }
        });
    }

    submitForm(document.getElementById('registerForm'), '/api/v1/auth/register');
    submitForm(document.getElementById('loginForm'), '/api/v1/auth/login');

    function appointmentCard(appointment) {
        const card = document.createElement('article');
        card.className = 'appointment-card';
        const title = document.createElement('h3');
        title.textContent = appointment.service;
        const summary = document.createElement('p');
        const [date, time] = appointment.startAt.split('T');
        summary.textContent = `${date} ${time.slice(0, 5)} Eastern Time · ${appointment.durationMinutes} minutes · ${appointment.status}`;
        card.append(title, summary);

        if (appointment.status === 'confirmed') {
            if (!appointment.intakeComplete) card.append(makeForm(appointment.id, 'intake'));
            if (!appointment.consentComplete) card.append(makeForm(appointment.id, 'consent'));
        }
        return card;
    }

    function makeForm(appointmentId, type) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = type === 'intake' ? 'Complete health intake' : 'Sign treatment consent';
        details.append(summary);
        const form = document.createElement('form');
        form.className = 'inline-form portal-form';
        if (type === 'intake') {
            form.innerHTML = `
                <label>Health conditions (separate with commas)<input name="conditions" maxlength="2000"></label>
                <label>Medications (separate with commas)<input name="medications" maxlength="2000"></label>
                <label>Allergies (separate with commas)<input name="allergies" maxlength="2000"></label>
                <label>Emergency contact<input name="emergencyContact" maxlength="300"></label>
                <label>Treatment preferences<textarea name="treatmentPreferences" maxlength="2000"></textarea></label>
                <label>Type your full name as an electronic signature<input name="signatureName" required minlength="2" maxlength="120"></label>
                <label><span><input type="checkbox" name="confirmed" required> I confirm this information is accurate to the best of my knowledge.</span></label>
                <button type="submit">Submit intake</button>`;
        } else {
            form.innerHTML = `
                <p>I understand the therapist will explain the planned treatment, answer my questions, and that I may pause or withdraw consent at any time.</p>
                <label>Type your full name as an electronic signature<input name="signatureName" required minlength="2" maxlength="120"></label>
                <label><span><input type="checkbox" name="confirmed" required> I have read and agree to the treatment consent above.</span></label>
                <button type="submit">Sign consent</button>`;
        }
        form.addEventListener('submit', async event => {
            event.preventDefault();
            const values = Object.fromEntries(new FormData(form));
            const payload = type === 'intake'
                ? {
                    conditions: split(values.conditions),
                    medications: split(values.medications),
                    allergies: split(values.allergies),
                    emergencyContact: values.emergencyContact,
                    treatmentPreferences: values.treatmentPreferences,
                    signatureName: values.signatureName,
                    confirmed: values.confirmed === 'on'
                }
                : {
                    treatmentConsent: 'I understand the therapist will explain the planned treatment, answer my questions, and that I may pause or withdraw consent at any time.',
                    signatureName: values.signatureName,
                    confirmed: values.confirmed === 'on'
                };
            const button = form.querySelector('button');
            button.disabled = true;
            try {
                const result = await api(`/api/v1/patient/appointments/${appointmentId}/${type}`, {
                    method: 'POST', body: JSON.stringify(payload)
                });
                show(`${type === 'intake' ? 'Intake' : 'Consent'} saved. Therapist notification: ${result.notificationStatus}.`);
                await loadPatient();
            } catch (error) {
                show(error.message, true);
                button.disabled = false;
            }
        });
        details.append(form);
        return details;
    }

    function split(value = '') {
        return value.split(',').map(part => part.trim()).filter(Boolean);
    }

    async function downloadReceipt(receipt) {
        try {
            const response = await fetch(`${API}/api/v1/receipts/${receipt.id}.pdf`, { credentials: 'include' });
            if (!response.ok) throw new Error('Receipt download failed');
            const url = URL.createObjectURL(await response.blob());
            const link = document.createElement('a');
            link.href = url;
            link.download = `${receipt.receiptNumber}.pdf`;
            link.click();
            URL.revokeObjectURL(url);
        } catch (error) {
            show(error.message, true);
        }
    }

    async function loadPatient() {
        try {
            const { user } = await api('/api/v1/auth/me');
            if (user.role !== 'patient') throw new Error('This page is for patient accounts.');
            authPanel.hidden = true;
            patientPanel.hidden = false;
            document.getElementById('patientGreeting').textContent = `Signed in as ${user.displayName}.`;
            const { appointments } = await api('/api/v1/patient/appointments');
            const list = document.getElementById('appointmentsList');
            list.replaceChildren();
            if (!appointments.length) list.textContent = 'No appointments are linked to this account yet.';
            for (const appointment of appointments) list.append(appointmentCard(appointment));
            const { receipts } = await api('/api/v1/patient/receipts');
            const receiptsList = document.getElementById('receiptsList');
            receiptsList.replaceChildren();
            if (!receipts.length) receiptsList.textContent = 'No receipts are available yet.';
            for (const receipt of receipts) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'portal-button';
                button.textContent = `${receipt.receiptNumber} · $${(receipt.amountCents / 100).toFixed(2)} · Download PDF`;
                button.addEventListener('click', () => downloadReceipt(receipt));
                receiptsList.append(button, document.createElement('br'));
            }
        } catch (error) {
            if (!error.message.includes('Sign in is required')) show(error.message, true);
        }
    }

    document.getElementById('logoutButton').addEventListener('click', async () => {
        try {
            await api('/api/v1/auth/logout', { method: 'POST' });
            location.reload();
        } catch (error) {
            show(error.message, true);
        }
    });

    const token = new URLSearchParams(location.hash.slice(1)).get('verify');
    if (token) {
        history.replaceState(null, '', `${location.pathname}${location.search}`);
        api('/api/v1/auth/verify', { method: 'POST', body: JSON.stringify({ token }) })
            .then(() => { show('Your email is verified.'); return loadPatient(); })
            .catch(error => show(error.message, true));
    } else {
        loadPatient();
    }
})();
