(() => {
  const API = location.hostname === 'localhost'
    ? 'http://localhost:3000'
    : location.hostname === '127.0.0.1'
      ? 'http://127.0.0.1:3000'
      : 'https://api.eringlenwellness.ca';
  const appointmentId = new URLSearchParams(location.search).get('appointmentId');
  const canvas = document.getElementById('sigCanvas');
  const signatureBox = document.getElementById('sigPadBox');
  const context = canvas.getContext('2d');
  const signatureStatus = document.getElementById('sigStatus');
  const signatureImage = document.getElementById('sigPrintImg');
  let signed = false;
  let drawing = false;
  let lastPosition = { x: 0, y: 0 };
  let currentPatient = null;
  const bodyMarks = {};

  function toast(message, duration = 3500) {
    const element = document.getElementById('toast');
    element.textContent = message;
    element.classList.add('show');
    setTimeout(() => element.classList.remove('show'), duration);
  }

  function setProgress(percent, message) {
    document.getElementById('progressBar').style.width = `${percent}%`;
    if (message) document.getElementById('progressMsg').textContent = message;
  }

  function showProgress(message) {
    document.getElementById('progressTitle').textContent = message;
    setProgress(0, 'Please wait…');
    document.getElementById('progress-overlay').classList.add('active');
  }

  function hideProgress() {
    document.getElementById('progress-overlay').classList.remove('active');
  }

  async function api(path, options = {}) {
    const response = await fetch(`${API}${path}`, {
      ...options,
      credentials: 'include',
      headers: {
        ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers
      }
    });
    const data = response.headers.get('content-type')?.includes('application/json')
      ? await response.json()
      : null;
    if (!response.ok) {
      const error = new Error(data?.error || `Request failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function updateMarkedAreas() {
    document.getElementById('markedAreas').value = Object.values(bodyMarks)
      .flatMap(areas => [...areas]).join(', ');
  }

  function clearAllMarks() {
    document.querySelectorAll('[id^="marks_"]').forEach(group => group.replaceChildren());
    Object.keys(bodyMarks).forEach(id => { bodyMarks[id] = new Set(); });
    updateMarkedAreas();
  }
  window.clearAllMarks = clearAllMarks;

  document.querySelectorAll('.area-zone').forEach(zone => {
    zone.addEventListener('click', function () {
      const svg = this.closest('svg');
      const area = this.dataset.area;
      const marks = svg.querySelector('[id^="marks_"]');
      bodyMarks[svg.id] ||= new Set();
      const existing = marks.querySelector(`[data-mark="${CSS.escape(area)}"]`);
      if (existing) {
        existing.remove();
        bodyMarks[svg.id].delete(area);
      } else {
        const x = Number(this.getAttribute('x')) + Number(this.getAttribute('width')) / 2;
        const y = Number(this.getAttribute('y')) + Number(this.getAttribute('height')) / 2;
        const mark = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        mark.setAttribute('x', x);
        mark.setAttribute('y', y + 5);
        mark.setAttribute('text-anchor', 'middle');
        mark.setAttribute('class', 'x-mark');
        mark.setAttribute('data-mark', area);
        mark.textContent = '✕';
        marks.append(mark);
        bodyMarks[svg.id].add(area);
      }
      updateMarkedAreas();
    });
  });

  function applySignatureStyle() {
    context.strokeStyle = '#1c2b3a';
    context.lineWidth = 2;
    context.lineCap = 'round';
    context.lineJoin = 'round';
  }

  function resizeSignatureCanvas() {
    const ratio = window.devicePixelRatio || 1;
    const bounds = canvas.getBoundingClientRect();
    const snapshot = signed ? canvas.toDataURL() : null;
    canvas.width = Math.round(bounds.width * ratio);
    canvas.height = Math.round(bounds.height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    applySignatureStyle();
    if (snapshot) {
      const image = new Image();
      image.onload = () => context.drawImage(image, 0, 0, bounds.width, bounds.height);
      image.src = snapshot;
    }
  }

  function pointerPosition(event) {
    const bounds = canvas.getBoundingClientRect();
    const point = event.touches ? event.touches[0] : event;
    return { x: point.clientX - bounds.left, y: point.clientY - bounds.top };
  }

  function startSignature(event) {
    event.preventDefault();
    drawing = true;
    lastPosition = pointerPosition(event);
    context.beginPath();
    context.arc(lastPosition.x, lastPosition.y, 0.8, 0, Math.PI * 2);
    context.fillStyle = '#1c2b3a';
    context.fill();
    applySignatureStyle();
    signed = true;
    signatureBox.classList.add('has-sig');
  }

  function drawSignature(event) {
    if (!drawing) return;
    event.preventDefault();
    const position = pointerPosition(event);
    context.beginPath();
    context.moveTo(lastPosition.x, lastPosition.y);
    context.lineTo(position.x, position.y);
    context.stroke();
    lastPosition = position;
  }

  function captureSignature() {
    if (!signed) return;
    signatureImage.src = canvas.toDataURL('image/png');
    signatureStatus.textContent = 'Signature ready';
  }

  function stopSignature() {
    if (!drawing) return;
    drawing = false;
    captureSignature();
  }

  function clearSignature() {
    const bounds = canvas.getBoundingClientRect();
    context.clearRect(0, 0, bounds.width, bounds.height);
    signed = false;
    drawing = false;
    signatureBox.classList.remove('has-sig');
    signatureImage.removeAttribute('src');
    signatureStatus.textContent = '';
  }
  window.clearSig = clearSignature;

  canvas.addEventListener('mousedown', startSignature);
  canvas.addEventListener('mousemove', drawSignature);
  canvas.addEventListener('mouseup', stopSignature);
  canvas.addEventListener('mouseleave', stopSignature);
  canvas.addEventListener('touchstart', startSignature, { passive: false });
  canvas.addEventListener('touchmove', drawSignature, { passive: false });
  canvas.addEventListener('touchend', stopSignature);
  window.addEventListener('load', resizeSignatureCanvas);
  window.addEventListener('resize', () => {
    clearTimeout(window._healthIntakeResize);
    window._healthIntakeResize = setTimeout(resizeSignatureCanvas, 120);
  });

  function clearAllFields() {
    if (!confirm('Clear all health-history answers and signature? This cannot be undone.')) return;
    document.querySelectorAll('input[type="text"],input[type="email"],input[type="tel"],input[type="date"],textarea')
      .forEach(field => { if (!field.readOnly) field.value = ''; });
    document.querySelectorAll('input[type="checkbox"],input[type="radio"]')
      .forEach(field => { field.checked = false; });
    document.querySelectorAll('select').forEach(field => { field.selectedIndex = 0; });
    clearAllMarks();
    clearSignature();
    if (currentPatient) {
      document.getElementById('fullName').value = currentPatient.displayName || '';
      document.getElementById('email').value = currentPatient.email || '';
      document.getElementById('phoneCell').value = currentPatient.phone || '';
    }
    updateSecondaryInsurance();
  }
  window.clearAllFields = clearAllFields;

  function collectAnswers() {
    const answers = {};
    document.querySelectorAll('input[type="text"],input[type="email"],input[type="tel"],input[type="date"],textarea')
      .forEach(field => { if (field.id && field.id !== 'markedAreas') answers[field.id] = field.value; });
    answers.markedAreas = document.getElementById('markedAreas').value;
    document.querySelectorAll('input[type="radio"]:checked').forEach(field => { answers[field.name] = field.value; });
    document.querySelectorAll('input[type="checkbox"]').forEach(field => { answers[field.id] = field.checked; });
    document.querySelectorAll('select').forEach(field => { if (field.id) answers[field.id] = field.value; });
    answers.signature = signed ? canvas.toDataURL('image/png') : '';
    answers.bodyMarks = Object.fromEntries(Object.entries(bodyMarks)
      .map(([svgId, areas]) => [svgId, [...areas]]));
    return answers;
  }

  async function generatePdf() {
    if (signed) captureSignature();
    const signaturePad = document.getElementById('sigPadBox');
    const signatureControls = document.querySelector('.sig-controls');
    const signaturePrint = document.getElementById('sigPrintArea');
    const toolbar = document.querySelector('.toolbar');
    const pageBreak = document.querySelector('.page-break-marker');
    const elements = [signaturePad, signatureControls, signaturePrint, toolbar, pageBreak];
    const previousDisplay = elements.map(element => element.style.display);
    const previousPlaceholders = new Map();
    document.querySelectorAll('input[placeholder]').forEach(field => {
      previousPlaceholders.set(field, field.getAttribute('placeholder'));
      field.setAttribute('placeholder', '');
    });
    signaturePad.style.display = 'none';
    signatureControls.style.display = 'none';
    signaturePrint.style.display = 'block';
    toolbar.style.display = 'none';
    pageBreak.style.display = 'none';
    try {
      const page = document.getElementById('formPage');
      const rendered = await html2canvas(page, {
        scale: 2,
        useCORS: true,
        logging: false,
        backgroundColor: '#ffffff',
        windowHeight: page.scrollHeight,
        windowWidth: page.scrollWidth
      });
      const { jsPDF } = window.jspdf;
      const image = rendered.toDataURL('image/jpeg', 0.92);
      const ratio = rendered.height / rendered.width;
      const pdf = new jsPDF({ orientation: 'p', unit: 'mm', format: 'a4' });
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();
      const imageHeight = pageWidth * ratio;
      for (let y = 0, index = 0; y < imageHeight; y += pageHeight, index += 1) {
        if (index) pdf.addPage();
        pdf.addImage(image, 'JPEG', 0, -y, pageWidth, imageHeight, undefined, 'FAST');
      }
      return pdf;
    } finally {
      elements.forEach((element, index) => { element.style.display = previousDisplay[index]; });
      previousPlaceholders.forEach((placeholder, field) => field.setAttribute('placeholder', placeholder));
    }
  }

  async function savePDF() {
    const patientName = (document.getElementById('fullName').value || 'Patient').replace(/\s+/g, '_');
    showProgress('Generating PDF…');
    try {
      const pdf = await generatePdf();
      setProgress(100, 'Done!');
      pdf.save(`HealthHistory_${patientName}.pdf`);
      hideProgress();
      toast('PDF saved to your downloads folder');
    } catch (error) {
      hideProgress();
      console.error(error);
      toast('PDF generation failed. Please try printing instead.');
    }
  }
  window.savePDF = savePDF;

  async function submitForm() {
    const name = document.getElementById('fullName').value.trim();
    const email = document.getElementById('email').value.trim();
    const signDate = document.getElementById('signDate').value;
    if (!name || !email) {
      toast('Enter your account name and email before submitting.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      document.getElementById('email').focus();
      toast('Enter a valid email address before submitting.');
      return;
    }
    for (const id of ['phoneHome', 'phoneCell', 'phoneWork', 'docPhone']) {
      const value = document.getElementById(id).value.trim();
      if (value && !/^\+?[0-9 ()-]{7,30}$/.test(value)) {
        document.getElementById(id).focus();
        toast('Enter a valid phone number before submitting.');
        return;
      }
    }
    if (!signDate) {
      document.getElementById('signDate').focus();
      toast('Enter today\'s date before submitting.');
      return;
    }
    if (!appointmentId || !currentPatient) {
      toast('Open this form from your signed-in patient portal.');
      return;
    }
    if (!signed) {
      toast('Please sign the form before submitting.');
      return;
    }
    const submitButton = document.querySelector('.btn-submit');
    submitButton.disabled = true;
    showProgress('Preparing health intake…');
    try {
      setProgress(15, 'Generating the signed PDF…');
      const pdf = await generatePdf();
      setProgress(55, 'Saving encrypted records…');
      const answers = collectAnswers();
      const formData = new FormData();
      formData.append('answers', JSON.stringify(answers));
      formData.append('pdf', pdf.output('blob'), `HealthHistory_${name.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`);

      const keyStorageName = `health-intake-idempotency:${appointmentId}`;
      let idempotencyKey = sessionStorage.getItem(keyStorageName);
      if (!idempotencyKey) {
        idempotencyKey = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
        sessionStorage.setItem(keyStorageName, idempotencyKey);
      }

      const result = await api(`/api/v1/patient/appointments/${encodeURIComponent(appointmentId)}/health-intake`, {
        method: 'POST',
        body: formData,
        headers: { 'Idempotency-Key': idempotencyKey }
      });
      sessionStorage.removeItem(keyStorageName);
      setProgress(100, 'Saved');
      pdf.save(`HealthHistory_${name.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`);
      hideProgress();
      toast(`Health intake submitted (version ${result.formVersion}). Your PDF copy was downloaded.`, 6000);
    } catch (error) {
      hideProgress();
      console.error('Health intake submission failed:', error);
      toast(`Submission failed: ${error.message}. Use Save PDF to keep a local copy.`, 6500);
    } finally {
      submitButton.disabled = false;
    }
  }
  window.submitForm = submitForm;

  function updateSecondaryInsurance() {
    const checkbox = document.getElementById('hasSecondaryIns');
    document.getElementById('secondaryInsSection').style.display = checkbox.checked ? 'block' : 'none';
  }

  function fillAnswers(answers) {
    for (const [key, value] of Object.entries(answers)) {
      const field = document.getElementById(key);
      if (field) {
        if (field.type === 'checkbox') field.checked = Boolean(value);
        else if (field.type !== 'radio' && !field.readOnly) field.value = value ?? '';
      }
      if (typeof value === 'string') {
        document.querySelectorAll(`input[type="radio"][name="${CSS.escape(key)}"]`)
          .forEach(radio => { radio.checked = radio.value === value; });
      }
    }
    if (answers.bodyMarks && typeof answers.bodyMarks === 'object') {
      clearAllMarks();
      for (const [svgId, areas] of Object.entries(answers.bodyMarks)) {
        const svg = document.getElementById(svgId);
        if (!svg || !Array.isArray(areas)) continue;
        const marks = svg.querySelector('[id^="marks_"]');
        bodyMarks[svgId] ||= new Set();
        for (const area of areas) {
          const zone = [...svg.querySelectorAll('.area-zone')].find(item => item.dataset.area === area);
          if (!zone) continue;
          const mark = document.createElementNS('http://www.w3.org/2000/svg', 'text');
          mark.setAttribute('x', Number(zone.getAttribute('x')) + Number(zone.getAttribute('width')) / 2);
          mark.setAttribute('y', Number(zone.getAttribute('y')) + Number(zone.getAttribute('height')) / 2 + 5);
          mark.setAttribute('text-anchor', 'middle');
          mark.setAttribute('class', 'x-mark');
          mark.setAttribute('data-mark', area);
          mark.textContent = '✕';
          marks.append(mark);
          bodyMarks[svgId].add(area);
        }
      }
      updateMarkedAreas();
    }
    updateSecondaryInsurance();
  }

  function restoreSignature(dataUrl) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => {
        const bounds = canvas.getBoundingClientRect();
        context.clearRect(0, 0, bounds.width, bounds.height);
        context.drawImage(image, 0, 0, bounds.width, bounds.height);
        signed = true;
        signatureBox.classList.add('has-sig');
        captureSignature();
        resolve();
      };
      image.onerror = reject;
      image.src = dataUrl;
    });
  }

  async function loadPatientIntake() {
    const submitButton = document.querySelector('.btn-submit');
    submitButton.disabled = true;
    try {
      if (!appointmentId) throw new Error('Open this health intake from your patient portal.');
      const { user } = await api('/api/v1/auth/me');
      if (user.role !== 'patient') throw new Error('Sign in with your patient account to complete this form.');
      currentPatient = user;
      const { appointments } = await api('/api/v1/patient/appointments');
      if (!appointments.some(appointment => appointment.id === appointmentId)) {
        throw new Error('This appointment is not linked to your patient account.');
      }
      document.getElementById('fullName').value = user.displayName || '';
      document.getElementById('email').value = user.email || '';
      document.getElementById('fullName').readOnly = true;
      document.getElementById('email').readOnly = true;
      if (user.phone) document.getElementById('phoneCell').value = user.phone;
      try {
        const { intake } = await api(`/api/v1/patient/appointments/${encodeURIComponent(appointmentId)}/intake`);
        const documentData = intake.answers ? intake : null;
        const answers = documentData?.answers || {
          meds: (intake.medications || []).join(', '),
          allergies: (intake.allergies || []).join(', '),
          otherConditions: (intake.conditions || []).join(', '),
          treatmentPreferences: intake.treatmentPreferences || ''
        };
        fillAnswers(answers);
        document.getElementById('fullName').value = user.displayName || '';
        document.getElementById('email').value = user.email || '';
        if (answers.signature) await restoreSignature(answers.signature);
      } catch (error) {
        if (error.status !== 404) throw error;
      }
      intakeSessionReady = true;
      submitButton.disabled = false;
    } catch (error) {
      toast(error.message, 6500);
    }
  }

  window.addEventListener('load', () => {
    const date = new Date();
    const pad = value => String(value).padStart(2, '0');
    document.getElementById('signDate').value =
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    document.getElementById('hasSecondaryIns').addEventListener('change', updateSecondaryInsurance);
    updateSecondaryInsurance();
    void loadPatientIntake();
  });
})();