(() => {
    const API = location.hostname === 'localhost'
        ? 'http://localhost:3000'
        : location.hostname === '127.0.0.1'
            ? 'http://127.0.0.1:3000'
            : 'https://api.eringlenwellness.ca';
    const status = document.getElementById('portalStatus');
    const authPanel = document.getElementById('authPanel');
    const patientPanel = document.getElementById('patientPanel');
    const bookingForm = document.getElementById('patientBookingForm');
    const bookingDate = document.getElementById('patientBookingDate');
    const bookingService = document.getElementById('patientBookingService');
    const bookingDuration = document.getElementById('patientBookingDuration');
    const bookingTime = document.getElementById('patientBookingTime');
    const bookingAvailability = document.getElementById('patientBookingAvailability');
    let bookingServices = [];
    let bookingRequestNumber = 0;

    function clinicDate() {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(new Date());
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        return `${values.year}-${values.month}-${values.day}`;
    }

    function resetBookingTime(message) {
        bookingTime.replaceChildren(new Option(message, ''));
        bookingTime.disabled = true;
    }

    async function updateBookingAvailability() {
        const requestNumber = ++bookingRequestNumber;
        resetBookingTime('Choose date, service, and duration first');
        const date = bookingDate.value;
        const serviceId = bookingService.value;
        const durationMinutes = bookingDuration.value;
        if (!date || !serviceId || !durationMinutes) {
            bookingAvailability.textContent = '';
            return;
        }

        bookingAvailability.textContent = 'Loading available times...';
        const query = new URLSearchParams({ date, serviceId, durationMinutes });
        try {
            const { slots, bufferMinutes } = await api(`/api/v1/availability?${query}`);
            if (requestNumber !== bookingRequestNumber) return;
            if (!slots.length) {
                resetBookingTime('No times available');
                bookingAvailability.textContent = 'Choose another date or session length.';
                return;
            }
            bookingTime.replaceChildren(new Option('Select an available time', ''));
            for (const slot of slots) {
                const [hours, minutes] = slot.time.split(':').map(Number);
                const label = new Date(Date.UTC(2020, 0, 1, hours, minutes))
                    .toLocaleTimeString('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
                bookingTime.add(new Option(label, slot.time));
            }
            bookingTime.disabled = false;
            bookingAvailability.textContent =
                `Times shown in Eastern Time. Requests require therapist approval. ${bufferMinutes}-minute buffer applies.`;
        } catch (error) {
            if (requestNumber !== bookingRequestNumber) return;
            resetBookingTime('Availability unavailable');
            bookingAvailability.textContent = error.message;
        }
    }

    async function loadBookingOptions() {
        bookingDate.min = clinicDate();
        try {
            const { enabled } = await api('/api/v1/booking-status');
            if (!enabled) {
                bookingForm.querySelectorAll('input, select, button').forEach(control => { control.disabled = true; });
                bookingAvailability.textContent = 'Online booking is currently unavailable. Please contact the clinic.';
                return;
            }
            const { services } = await api('/api/v1/services');
            bookingServices = services;
            bookingService.replaceChildren(new Option('Select a service', ''));
            for (const service of services) bookingService.add(new Option(service.name, service.id));
            bookingService.disabled = false;
            bookingDate.disabled = false;
            bookingDuration.disabled = true;
            bookingForm.querySelector('button[type="submit"]').disabled = false;
        } catch (error) {
            bookingForm.querySelectorAll('input, select, button').forEach(control => { control.disabled = true; });
            bookingAvailability.textContent = error.message || 'Booking options are temporarily unavailable.';
        }
    }

    bookingDate.addEventListener('change', updateBookingAvailability);
    bookingService.addEventListener('change', () => {
        const selected = bookingServices.find(service => service.id === bookingService.value);
        bookingDuration.replaceChildren(new Option(selected ? 'Select a duration' : 'Select a service first', ''));
        if (selected) {
            for (const rate of selected.rates) {
                const price = (rate.priceCents / 100).toFixed(2);
                bookingDuration.add(new Option(
                    `${rate.durationMinutes} minutes · $${price} ${rate.currency}`,
                    String(rate.durationMinutes)
                ));
            }
            bookingDuration.disabled = false;
        } else {
            bookingDuration.disabled = true;
        }
        updateBookingAvailability();
    });
    bookingDuration.addEventListener('change', updateBookingAvailability);

    bookingForm.addEventListener('submit', async event => {
        event.preventDefault();
        const button = bookingForm.querySelector('button[type="submit"]');
        button.disabled = true;
        bookingAvailability.textContent = 'Submitting appointment request...';
        try {
            const result = await api('/api/v1/patient/appointment-requests', {
                method: 'POST',
                body: JSON.stringify({
                    date: bookingDate.value,
                    time: bookingTime.value,
                    serviceId: bookingService.value,
                    durationMinutes: Number(bookingDuration.value)
                })
            });
            bookingAvailability.textContent =
                `Request ${result.requestId.slice(0, 8)} submitted and pending therapist approval.`;
            bookingDate.value = '';
            bookingService.value = '';
            bookingDuration.replaceChildren(new Option('Select a service first', ''));
            bookingDuration.disabled = true;
            resetBookingTime('Choose date, service, and duration first');
            await loadPatient();
        } catch (error) {
            bookingAvailability.textContent = error.message;
        } finally {
            button.disabled = false;
        }
    });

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
            card.append(makeForm(appointment.id, 'intake', appointment.intakeComplete));
            if (!appointment.consentComplete) card.append(makeForm(appointment.id, 'consent'));
        }
        return card;
    }

    function makeForm(appointmentId, type, alreadySubmitted = false) {
        if (type === 'intake') {
            const link = document.createElement('a');
            link.className = 'portal-button';
            link.href = `hh.html?appointmentId=${encodeURIComponent(appointmentId)}`;
            link.textContent = alreadySubmitted ? 'Review or update health intake' : 'Complete health intake';
            return link;
        }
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

    function downloadReceipt(receipt) {
        window.open(`invoice.html?receiptId=${encodeURIComponent(receipt.id)}`, '_blank', 'noopener');
    }

    async function loadPatient() {
        try {
            const { user } = await api('/api/v1/auth/me');
            if (user.role !== 'patient') throw new Error('This page is for patient accounts.');
            authPanel.hidden = true;
            patientPanel.hidden = false;
            document.getElementById('patientGreeting').textContent = `Signed in as ${user.displayName}.`;
            await loadBookingOptions();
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
