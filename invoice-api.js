(() => {
    const API = location.hostname === 'localhost'
        ? 'http://localhost:3000'
        : location.hostname === '127.0.0.1'
            ? 'http://127.0.0.1:3000'
            : 'https://api.eringlenwellness.ca';
    const params = new URLSearchParams(location.search);
    const appointmentId = params.get('appointmentId');
    const invoiceId = params.get('invoiceId');
    const receiptId = params.get('receiptId');
    const submitButton = document.querySelector('.toolbar .tbtn-submit');
    const clearButton = document.querySelector('.toolbar .tbtn-clear');
    let invoiceDraftLoaded = false;

    async function api(path, options = {}) {
        const response = await fetch(`${API}${path}`, {
            ...options,
            credentials: 'include',
            headers: {
                ...(options.body ? { 'Content-Type': 'application/json' } : {}),
                ...options.headers
            }
        });
        const data = response.headers.get('content-type')?.includes('application/json')
            ? await response.json()
            : null;
        if (!response.ok) {
            const error = new Error(data?.error || `Request failed (${response.status})`);
            error.data = data;
            throw error;
        }
        return data;
    }

    function setValue(id, value) {
        const element = document.getElementById(id);
        if (element && value !== undefined && value !== null) element.value = value;
    }

    function moneyToCents(value) {
        const amount = Number(value);
        if (!Number.isFinite(amount) || amount <= 0) return 0;
        return Math.round(amount * 100);
    }

    function paymentMethod(value) {
        const normalized = value.toLowerCase();
        if (normalized.includes('e-transfer')) return 'etransfer';
        if (normalized.includes('insurance')) return 'insurance';
        if (normalized.includes('cash')) return 'cash';
        if (normalized.includes('card')) return 'card';
        return 'other';
    }

    function templatePaymentMethod(value) {
        return {
            etransfer: 'E-Transfer',
            insurance: 'Insurance Direct Billing',
            cash: 'Cash',
            card: 'Credit Card',
            other: 'Cheque'
        }[value] || 'Other';
    }

    function clearRows() {
        document.getElementById('treatmentBody').replaceChildren();
        document.getElementById('paymentMethodsList').replaceChildren();
        rowCount = 0;
        paymentRowCount = 0;
    }

    function setTreatmentLines(lines) {
        clearRows();
        for (const item of lines) {
            const amount = (Number(item.amountCents) / 100).toFixed(2);
            addTreatmentRow(RATE_CARD.length - 1, item.description, item.durationMinutes || '', amount);
            const rowId = rowCount;
            document.getElementById(`amt-${rowId}`).value = amount;
        }
        recalc();
    }

    function fillDraft(draft) {
        setValue('invoiceNum', draft.invoiceNumber);
        setValue('invoiceDate', draft.serviceDate);
        setValue('invoiceTime', draft.serviceTime);
        setValue('rmtName', draft.therapistName);
        setValue('rmtReg', draft.therapistRegistration);
        setValue('patientName', draft.patientName);
        setValue('patientPhone', draft.patientPhone);
        setValue('patientAddr', draft.patientAddress);
        setValue('patientCity', draft.patientCity);
        setValue('patientDOB', draft.patientDOB);
        setValue('insurancePlan', draft.insurancePlan);
        setValue('policyNum', draft.policyNumber);
        setValue('referringMD', draft.referringMD);
        document.getElementById('invoiceDate').readOnly = true;
        document.getElementById('invoiceTime').readOnly = true;
        document.getElementById('rmtName').readOnly = true;
        document.getElementById('patientName').readOnly = true;
        document.getElementById('patientPhone').readOnly = true;
        clearButton.hidden = true;
        const rateType = draft.service.toLowerCase().includes('lymphatic')
            ? 'Lymphatic Drainage Massage'
            : draft.service.toLowerCase().includes('hot stone')
                ? 'Hot Stone Therapy'
                : draft.service.toLowerCase().includes('cupping')
                    ? 'Cupping Therapy'
                    : 'Swedish & Deep Tissue';
        const rateIndex = RATE_CARD.findIndex(rate =>
            rate.type === rateType && Number(rate.mins) === Number(draft.durationMinutes));
        if (rateIndex > 0) {
            setTreatmentLines([{
                description: RATE_CARD[rateIndex].label,
                durationMinutes: draft.durationMinutes,
                amountCents: Math.round(RATE_CARD[rateIndex].price * 100)
            }]);
        } else {
            setTreatmentLines([{
                description: draft.service,
                durationMinutes: draft.durationMinutes,
                amountCents: 0
            }]);
            document.getElementById(`amt-${rowCount}`).value = '';
        }
    }

    function setReadOnly() {
        window.invoiceReadOnly = true;
        document.body.classList.add('invoice-read-only');
        document.querySelectorAll('#invoiceDoc input, #invoiceDoc select, #invoiceDoc textarea, #invoiceDoc button')
            .forEach(element => { element.disabled = true; });
        submitButton.hidden = true;
        clearButton.hidden = true;
        document.querySelector('.add-row-btn').hidden = true;
        document.querySelector('.sp-clear').hidden = true;
    }

    async function fillSavedInvoice(data) {
        const { invoice, payments, refunds } = data;
        const details = invoice.details || {};
        const metadata = details.metadata || {};
        const legacyItem = [{
            description: invoice.service,
            durationMinutes: invoice.durationMinutes,
            amountCents: invoice.amountCents
        }];
        setValue('invoiceNum', invoice.invoiceNumber || `EG-${invoice.id.slice(0, 8).toUpperCase()}`);
        setValue('invoiceDate', metadata.invoiceDate || String(invoice.serviceDate).slice(0, 10));
        setValue('invoiceTime', metadata.invoiceTime || '');
        setValue('rmtName', metadata.therapistName || invoice.therapist);
        setValue('rmtReg', invoice.therapistRegistration);
        setValue('patientName', invoice.patient);
        setValue('patientPhone', invoice.patientPhone);
        setValue('patientAddr', metadata.patientAddress || '');
        setValue('patientCity', metadata.patientCity || '');
        setValue('patientDOB', metadata.patientDOB || '');
        setValue('insurancePlan', metadata.insurancePlan || '');
        setValue('policyNum', metadata.policyNumber || '');
        setValue('referringMD', metadata.referringMD || '');
        setValue('signDate', metadata.signedDate || '');
        clearRows();
        const lineItems = details.lineItems?.length ? details.lineItems : legacyItem;
        for (const item of lineItems) {
            const amount = (Number(item.amountCents) / 100).toFixed(2);
            addTreatmentRow(RATE_CARD.length - 1, item.description, item.durationMinutes || '', amount);
            document.getElementById(`amt-${rowCount}`).value = amount;
        }
        const refundsByPayment = new Map();
        for (const refund of refunds) {
            refundsByPayment.set(refund.paymentId, (refundsByPayment.get(refund.paymentId) || 0) + Number(refund.amountCents));
        }
        for (const payment of payments) {
            const netAmount = Number(payment.amountCents) - (refundsByPayment.get(payment.id) || 0);
            if (netAmount <= 0) continue;
            addPaymentMethodRow(
                templatePaymentMethod(payment.method),
                (netAmount / 100).toFixed(2)
            );
        }
        if (metadata.signatureDataUrl) await pads.rmt.restore(metadata.signatureDataUrl);
        if (metadata.signedDate) setValue('signDate', metadata.signedDate);
        recalc();
        setReadOnly();
        const banner = document.getElementById('successBanner');
        banner.querySelector('strong').textContent = `Invoice ${invoice.invoiceNumber || ''} · ${invoice.status}`;
        banner.lastChild.textContent = ' This saved invoice is read-only. Use Save PDF or your browser print command to keep a copy.';
        banner.classList.add('show');
    }

    async function fillReceiptDocument(data) {
        const { receipt, invoice, payment } = data;
        await fillSavedInvoice({ invoice, payments: [payment], refunds: [] });
        window.receiptNumber = receipt.receiptNumber;
        document.querySelector('.receipt-title').textContent = 'PAYMENT RECEIPT';
        const issuedAt = new Date(receipt.issuedAt);
        const issuedText = Number.isNaN(issuedAt.getTime()) ? '' : issuedAt.toLocaleString();
        document.querySelector('.receipt-sub').textContent =
            `Receipt #${receipt.receiptNumber}${issuedText ? ` · Issued ${issuedText}` : ''}`;
        document.getElementById('balanceDue').textContent =
            (Number(receipt.balanceCents) / 100).toFixed(2);
        const banner = document.getElementById('successBanner');
        banner.querySelector('strong').textContent = `Receipt ${receipt.receiptNumber}`;
        banner.lastChild.textContent = ' This payment receipt is read-only and matches the clinic invoice template.';
    }

    function collectInvoicePayload() {
        const lineItems = [...document.querySelectorAll('#treatmentBody tr')].map(row => {
            const id = row.id.slice(4);
            const selected = RATE_CARD[Number(document.getElementById(`svc-${id}`).value)];
            const description = selected?.custom
                ? document.getElementById(`svc-custom-${id}`).value.trim()
                : selected?.label;
            const durationValue = document.getElementById(`dur-${id}`).value.trim();
            if (durationValue && (!Number.isInteger(Number(durationValue))
                || Number(durationValue) < 1 || Number(durationValue) > 600)) {
                throw new Error('Treatment duration must be between 1 and 600 minutes.');
            }
            return {
                description: description || '',
                ...(durationValue ? { durationMinutes: Number(durationValue) } : {}),
                amountCents: moneyToCents(document.getElementById(`amt-${id}`).value)
            };
        }).filter(item => item.description || item.amountCents);
        if (!lineItems.length || lineItems.some(item => !item.description || !item.amountCents)) {
            throw new Error('Add a treatment description and a price before submitting.');
        }
        const payments = [...document.querySelectorAll('[id^="payMethod-"]')].map(methodSelect => {
            const id = methodSelect.id.slice('payMethod-'.length);
            const amountValue = document.getElementById(`payAmount-${id}`).value.trim();
            if (amountValue && (!Number.isFinite(Number(amountValue)) || Number(amountValue) <= 0)) {
                throw new Error('Payment amounts must be greater than zero.');
            }
            const amountCents = moneyToCents(amountValue);
            if (!amountCents) return null;
            if (!methodSelect.value) throw new Error('Choose a payment method for every payment amount.');
            return { method: paymentMethod(methodSelect.value), amountCents };
        }).filter(Boolean);
        const amountCents = lineItems.reduce((sum, item) => sum + item.amountCents, 0);
        const paidCents = payments.reduce((sum, payment) => sum + payment.amountCents, 0);
        if (paidCents > amountCents) throw new Error('Amount paid cannot exceed the invoice total.');
        pads.rmt.capture();
        const metadata = {
            invoiceDate: document.getElementById('invoiceDate').value,
            invoiceTime: document.getElementById('invoiceTime').value,
            therapistName: document.getElementById('rmtName').value.trim(),
            patientAddress: document.getElementById('patientAddr').value.trim(),
            patientCity: document.getElementById('patientCity').value.trim(),
            patientDOB: document.getElementById('patientDOB').value,
            insurancePlan: document.getElementById('insurancePlan').value.trim(),
            policyNumber: document.getElementById('policyNum').value.trim(),
            referringMD: document.getElementById('referringMD').value.trim(),
            signedDate: document.getElementById('signDate').value,
            signatureDataUrl: document.getElementById('rmtSigCanvas').toDataURL('image/png')
        };
        for (const [key, value] of Object.entries(metadata)) {
            if (!value) delete metadata[key];
        }
        return {
            therapistRegistration: document.getElementById('rmtReg').value.trim(),
            invoiceNumber: document.getElementById('invoiceNum').value.trim(),
            lineItems,
            payments,
            metadata
        };
    }

    async function saveInvoice() {
        if (invoiceId) {
            showToast('This invoice is read-only.','info');
            return;
        }
        if (!appointmentId) {
            showToast('Open invoice generation from a completed appointment in the therapist portal.','error',6000);
            return;
        }
        if (!validate()) return;
        submitButton.disabled = true;
        progShow('Saving invoice…');
        try {
            const payload = collectInvoicePayload();
            if (!payload.therapistRegistration) throw new Error('Enter the RMT registration number.');
            progSet(35, 'Saving securely to the clinic API…');
            const result = await api(`/api/v1/therapist/appointments/${encodeURIComponent(appointmentId)}/invoice`, {
                method: 'POST',
                body: JSON.stringify(payload)
            });
            setValue('invoiceNum', result.invoiceNumber);
            history.replaceState(null, '', `${location.pathname}?invoiceId=${encodeURIComponent(result.invoiceId)}`);
            document.getElementById('successBanner').classList.add('show');
            progSet(70, 'Creating a local PDF copy…');
            setReadOnly();
            try {
                const pdf = await generatePDF();
                pdf.save(buildFileName());
                progSet(100, 'Invoice saved');
                showToast('Invoice saved and PDF downloaded.','success',7000);
            } catch (pdfError) {
                console.error('Invoice saved, but PDF generation failed:', pdfError);
                showToast('Invoice saved. PDF could not be generated; use your browser print command.','error',7000);
            }
        } catch (error) {
            showToast(error.message, 'error', 7000);
        } finally {
            progHide();
            submitButton.disabled = false;
        }
    }

    window.submitClinicInvoice = saveInvoice;

    window.addEventListener('load', async () => {
        if (!appointmentId && !invoiceId && !receiptId) {
            submitButton.disabled = true;
            showToast('Open invoice generation from a completed appointment in the therapist portal.','error',7000);
            return;
        }
        submitButton.disabled = true;
        try {
            if (receiptId) {
                progShow('Loading payment receipt…');
                const data = await api(`/api/v1/receipts/${encodeURIComponent(receiptId)}`);
                await fillReceiptDocument(data);
                progShow('Preparing receipt PDF…');
                try {
                    const pdf = await generatePDF();
                    pdf.save(`Receipt_${String(data.receipt.receiptNumber).replace(/[^a-zA-Z0-9._-]/g, '')}.pdf`);
                    showToast('Receipt PDF downloaded using the invoice template.','success',7000);
                } catch (pdfError) {
                    console.error('Receipt loaded, but PDF generation failed:', pdfError);
                    showToast('Receipt loaded. Use Save PDF or your browser print command.','error',7000);
                }
            } else if (invoiceId) {
                progShow('Loading saved invoice…');
                const data = await api(`/api/v1/therapist/invoices/${encodeURIComponent(invoiceId)}`);
                await fillSavedInvoice(data);
                showToast('Saved invoice loaded.','success');
            } else {
                progShow('Loading appointment…');
                const draft = await api(`/api/v1/therapist/appointments/${encodeURIComponent(appointmentId)}/invoice-draft`);
                fillDraft(draft);
                invoiceDraftLoaded = true;
            }
        } catch (error) {
            if (error.data?.invoiceId) {
                location.replace(`${location.pathname}?invoiceId=${encodeURIComponent(error.data.invoiceId)}`);
                return;
            }
            showToast(error.message, 'error', 7000);
            submitButton.disabled = true;
        } finally {
            progHide();
            if (!invoiceId && appointmentId) submitButton.disabled = !invoiceDraftLoaded;
        }
    });
})();
