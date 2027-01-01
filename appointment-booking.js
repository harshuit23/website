(() => {
    const API_BASE_URL = window.location.hostname === 'localhost'
        ? 'http://localhost:3000'
        : window.location.hostname === '127.0.0.1'
            ? 'http://127.0.0.1:3000'
            : 'https://api.eringlenwellness.ca';
    const form = document.getElementById('appointmentForm');
    if (!form) return;

    const serviceSelect = document.getElementById('apptService');
    const durationSelect = document.getElementById('apptDuration');
    const dateInput = document.getElementById('apptDate');
    const timeSelect = document.getElementById('apptTime');
    const availabilityNote = document.getElementById('availabilityNote');
    const status = document.getElementById('appointmentStatus');
    const submitButton = form.querySelector('button[type="submit"]');
    let availabilityRequest = 0;
    let servicesList = [];
    let bookingEnabled = false;

    function showStatus(message, kind) {
        status.textContent = message;
        status.className = `appointment-status ${kind}`;
        status.style.display = 'block';
    }

    function setPlaceholder(select, text) {
        select.replaceChildren(new Option(text, ''));
        select.disabled = true;
    }

    function torontoDate() {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Toronto',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).formatToParts(new Date());
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        return `${values.year}-${values.month}-${values.day}`;
    }

    async function readJson(response) {
        const data = await response.json();
        if (!response.ok) {
            throw new Error(data.error || 'The request could not be completed.');
        }
        return data;
    }

    async function loadServices() {
        try {
            const bookingStatusResponse = await fetch(`${API_BASE_URL}/api/v1/booking-status`);
            const bookingStatus = await readJson(bookingStatusResponse);
            if (!bookingStatus.enabled) {
                bookingEnabled = false;
                form.querySelectorAll('input, select, button').forEach(control => {
                    control.disabled = true;
                });
                availabilityNote.textContent = 'Online booking is currently unavailable. Please contact the clinic by phone.';
                return;
            }

            bookingEnabled = true;
            form.querySelectorAll('input, select, button').forEach(control => {
                control.disabled = false;
            });
            setPlaceholder(durationSelect, 'Select a service first');
            setPlaceholder(timeSelect, 'Select a date, service and duration first');
            const response = await fetch(`${API_BASE_URL}/api/v1/services`);
            const { services } = await readJson(response);
            servicesList = services;
            serviceSelect.replaceChildren(new Option('Select a service', ''));

            for (const service of servicesList) {
                serviceSelect.add(new Option(service.name, service.id));
            }
            serviceSelect.disabled = false;
        } catch {
            bookingEnabled = false;
            setPlaceholder(serviceSelect, 'Services temporarily unavailable');
            form.querySelectorAll('input, select, button').forEach(control => {
                control.disabled = true;
            });
            availabilityNote.textContent = 'Please contact the clinic to request an appointment.';
        }
    }

    async function updateAvailability() {
        const requestNumber = ++availabilityRequest;
        setPlaceholder(timeSelect, 'Select a date, service and duration first');

        if (!dateInput.value || !serviceSelect.value || !durationSelect.value) {
            availabilityNote.textContent = '';
            return;
        }

        availabilityNote.textContent = 'Loading available times...';
        const query = new URLSearchParams({
            date: dateInput.value,
            serviceId: serviceSelect.value,
            durationMinutes: durationSelect.value
        });

        try {
            const response = await fetch(`${API_BASE_URL}/api/v1/availability?${query}`);
            const { slots, bufferMinutes } = await readJson(response);
            if (requestNumber !== availabilityRequest) return;

            if (slots.length === 0) {
                setPlaceholder(timeSelect, 'No times available for this selection');
                availabilityNote.textContent = 'Choose another date or session length.';
                return;
            }

            timeSelect.replaceChildren(new Option('Select an available time', ''));
            for (const slot of slots) {
                const [hours, minutes] = slot.time.split(':').map(Number);
                const label = new Date(Date.UTC(2020, 0, 1, hours, minutes))
                    .toLocaleTimeString('en-US', {
                        timeZone: 'UTC',
                        hour: 'numeric',
                        minute: '2-digit'
                    });
                timeSelect.add(new Option(label, slot.time));
            }
            timeSelect.disabled = false;
            availabilityNote.textContent =
                `Times shown in Eastern Time; includes a ${bufferMinutes}-minute appointment buffer. Requests require therapist approval.`;
        } catch (error) {
            if (requestNumber !== availabilityRequest) return;
            setPlaceholder(timeSelect, 'Availability temporarily unavailable');
            availabilityNote.textContent = error.message;
        }
    }

    async function loadDurations() {
        setPlaceholder(durationSelect, 'Select a service first');
        if (!serviceSelect.value) {
            await updateAvailability();
            return;
        }

        try {
            const selectedService = servicesList.find(service => service.id === serviceSelect.value);
            if (!selectedService) throw new Error('This service is not available.');

            durationSelect.replaceChildren(new Option('Select duration', ''));
            for (const rate of selectedService.rates) {
                const price = (rate.priceCents / 100).toFixed(2);
                durationSelect.add(new Option(
                    `${rate.durationMinutes} minutes · $${price} ${rate.currency}`,
                    String(rate.durationMinutes)
                ));
            }
            durationSelect.disabled = false;
        } catch (error) {
            setPlaceholder(durationSelect, 'Durations temporarily unavailable');
            availabilityNote.textContent = error.message;
        }
        await updateAvailability();
    }

    dateInput.min = torontoDate();
    form.querySelectorAll('input, select, button').forEach(control => {
        control.disabled = true;
    });
    setPlaceholder(timeSelect, 'Select a date, service and duration first');
    setPlaceholder(serviceSelect, 'Loading services...');
    setPlaceholder(durationSelect, 'Select a service first');

    dateInput.addEventListener('change', updateAvailability);
    serviceSelect.addEventListener('change', loadDurations);
    durationSelect.addEventListener('change', updateAvailability);

    form.addEventListener('submit', async event => {
        event.preventDefault();
        submitButton.disabled = true;
        showStatus('Submitting appointment request...', 'loading');

        const payload = {
            name: document.getElementById('apptName').value.trim(),
            email: document.getElementById('apptEmail').value.trim(),
            phone: document.getElementById('apptPhone').value.trim(),
            date: dateInput.value,
            time: timeSelect.value,
            serviceId: serviceSelect.value,
            durationMinutes: Number(durationSelect.value)
        };

        try {
            const response = await fetch(`${API_BASE_URL}/api/v1/appointment-requests`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const result = await readJson(response);
            showStatus(
                `Request ${result.requestId.slice(0, 8)} received and pending therapist approval. This is not a confirmed appointment.`,
                'success'
            );
            form.reset();
            dateInput.min = torontoDate();
            setPlaceholder(timeSelect, 'Select a date, service and duration first');
            setPlaceholder(durationSelect, 'Select a service first');
            await loadServices();
            availabilityNote.textContent = '';
        } catch (error) {
            showStatus(error.message, 'error');
        } finally {
            submitButton.disabled = !bookingEnabled;
        }
    });

    loadServices();
})();
