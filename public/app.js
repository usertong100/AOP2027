import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js';
import {
  initializeFirestore,
  doc,
  getDoc,
  setDoc,
  serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

const LOCAL_DRAFT_KEY = 'aop2027_draft_v1';
const COLLECTION_NAME = 'aop2027';
const MAX_FIELD_LENGTH = 500;
const MAX_LONG_FIELD_LENGTH = 6000;
const MAX_FIELDS = 500;
const LONG_FIELD_KEYS = new Set(['intro_ai', 'sec5_ai']);

const OperationType = Object.freeze({
  GET: 'get',
  WRITE: 'write',
});

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = initializeFirestore(app, {
  experimentalAutoDetectLongPolling: true,
});
const googleProvider = new GoogleAuthProvider();

const ui = {
  userLabel: document.getElementById('aop-user'),
  authBtn: document.getElementById('aop-auth-btn'),
  saveBtn: document.getElementById('aop-save-btn'),
  printBtn: document.getElementById('aop-print-btn'),
  clearBtn: document.getElementById('aop-clear-btn'),
  confirmBar: document.getElementById('aop-confirm-bar'),
  confirmYes: document.getElementById('aop-confirm-yes'),
  confirmNo: document.getElementById('aop-confirm-no'),
  status: document.getElementById('aop-status'),
};

let currentUser = null;
let authReady = false;
let isDirty = false;
let isSaving = false;
let lastSavedSnapshot = '{}';
const fieldMap = new Map();

function setStatus(message, tone = 'neutral') {
  if (!ui.status) return;
  ui.status.textContent = message;
  ui.status.dataset.tone = tone;
}

function sanitizeText(value, maxLen = MAX_FIELD_LENGTH) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    code: error?.code || 'unknown',
    authInfo: {
      userId: auth.currentUser?.uid || null,
      email: auth.currentUser?.email || null,
    },
  };
  if (errInfo.code === 'unavailable' || errInfo.error.includes('offline')) {
    console.warn('Firestore unavailable (using local draft backup):', JSON.stringify(errInfo));
  } else {
    console.error('Firestore Error:', JSON.stringify(errInfo));
  }
  return errInfo;
}

function friendlyErrorMessage(error) {
  const code = error?.code || '';
  if (code === 'auth/unauthorized-domain') {
    return `សូមបន្ថែម domain "${window.location.hostname}" ក្នុង Firebase Auth → Authorized domains`;
  }
  if (code === 'auth/operation-not-allowed') {
    return 'សូមបើក Google Sign-In ក្នុង Firebase Console → Authentication';
  }
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return 'បានបោះបង់ការចូលគណនី';
  }
  if (code === 'auth/popup-blocked') {
    return 'កម្មវិធីរុករកបានបិទផ្ទាំងចូលគណនី (popup) សូមអនុញ្ញាត popup';
  }
  if (code === 'permission-denied') {
    return 'គ្មានសិទ្ធិចូលប្រើ Firestore — សូមពិនិត្យ firestore.rules ក្នុងគម្រោង Firebase';
  }
  if (code === 'unavailable' || code === 'not-found' || String(error?.message || '').includes('offline')) {
    return `មិនទាន់មាន Firestore Database "(default)" ក្នុងគម្រោង "${firebaseConfig.projectId}" ឬការភ្ជាប់អ៊ីនធឺណិតរំខាន — ទិន្នន័យត្រូវបានរក្សាទុកបណ្តោះអាសន្នក្នុងម៉ាស៊ីន។`;
  }
  if (code === 'resource-exhausted') {
    return 'កូតា Firestore ពេញហើយ សូមព្យាយាមម្តងទៀតពេលក្រោយ';
  }
  return `មានបញ្ហា៖ ${error?.message || code || 'មិនស្គាល់'}`;
}

function registerField(el, key, placeholder = '') {
  el.setAttribute('contenteditable', 'true');
  el.setAttribute('spellcheck', 'false');
  el.dataset.field = key;
  el.classList.add('aop-editable');
  if (el.classList.contains('d') && el.style.width) {
    el.style.minWidth = el.style.width;
    el.style.width = 'auto';
  }
  if (placeholder) el.dataset.placeholder = placeholder;

  el.addEventListener('input', () => {
    if (el.textContent.length > MAX_FIELD_LENGTH) {
      el.textContent = el.textContent.slice(0, MAX_FIELD_LENGTH);
      placeCaretAtEnd(el);
    }
    markDirty();
  });

  el.addEventListener('paste', (event) => {
    event.preventDefault();
    const text = (event.clipboardData || window.clipboardData).getData('text/plain');
    const clean = text.replace(/\r?\n+/g, ' ').slice(0, MAX_FIELD_LENGTH);
    document.execCommand('insertText', false, clean);
  });

  el.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !el.classList.contains('fill')) {
      event.preventDefault();
      el.blur();
    }
  });

  fieldMap.set(key, el);
}

function placeCaretAtEnd(el) {
  const range = document.createRange();
  const sel = window.getSelection();
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

function wireEditableFields() {
  let dIdx = 0;
  document.querySelectorAll('.d').forEach((el) => {
    registerField(el, `d_${dIdx++}`);
  });

  const schoolLine = document.querySelector('.doc-head .school-line');
  if (schoolLine) {
    schoolLine.innerHTML = 'សាលា <span class="d" style="width:12em"></span>';
    const schoolSpan = schoolLine.querySelector('.d');
    if (schoolSpan) registerField(schoolSpan, 'school_line');
  }

  let bIdx = 0;
  document.querySelectorAll('li.blank-line .fill').forEach((el) => {
    registerField(el, `b_${bIdx++}`);
  });

  let kRow = 0;
  document.querySelectorAll('table.kpi tbody tr').forEach((tr) => {
    if (tr.classList.contains('band')) return;
    const cells = tr.querySelectorAll('td');
    for (let col = 2; col < cells.length; col++) {
      registerField(cells[col], `k_${kRow}_${col}`);
    }
    kRow++;
  });

  const introBox = document.getElementById('ai-intro-box');
  if (introBox) registerLongField(introBox, 'intro_ai');

  const sec5Body = document.getElementById('sec-5-body');
  if (sec5Body) registerLongField(sec5Body, 'sec5_ai');
}

function registerLongField(el, key) {
  el.setAttribute('contenteditable', 'true');
  el.setAttribute('spellcheck', 'false');
  el.dataset.field = key;
  el.addEventListener('input', () => {
    if (el.textContent.length > MAX_LONG_FIELD_LENGTH) {
      el.textContent = el.textContent.slice(0, MAX_LONG_FIELD_LENGTH);
      placeCaretAtEnd(el);
    }
    if (key === 'sec5_ai') syncSection5Visibility();
    markDirty();
  });
  el.addEventListener('paste', (event) => {
    event.preventDefault();
    const text = (event.clipboardData || window.clipboardData).getData('text/plain');
    document.execCommand('insertText', false, text.slice(0, MAX_LONG_FIELD_LENGTH));
  });
  fieldMap.set(key, el);
}

function syncSection5Visibility() {
  const sec5Page = document.getElementById('sec-5-ai');
  const sec5Body = document.getElementById('sec-5-body');
  const tocPg5 = document.getElementById('toc-pg-5');
  const hasContent = Boolean(sec5Body && sec5Body.textContent.trim().length > 0);
  if (sec5Page) sec5Page.hidden = !hasContent;
  if (tocPg5) tocPg5.textContent = hasContent ? '១១' : '';
}

function collectFields() {
  const fields = {};
  let count = 0;
  for (const [key, el] of fieldMap.entries()) {
    if (count >= MAX_FIELDS) break;
    const maxLen = LONG_FIELD_KEYS.has(key) ? MAX_LONG_FIELD_LENGTH : MAX_FIELD_LENGTH;
    const val = sanitizeText(el.textContent, maxLen);
    if (val) {
      fields[key] = val;
      count++;
    }
  }
  return fields;
}

function applyFields(fields) {
  const source = fields && typeof fields === 'object' ? fields : {};
  for (const [key, el] of fieldMap.entries()) {
    const maxLen = LONG_FIELD_KEYS.has(key) ? MAX_LONG_FIELD_LENGTH : MAX_FIELD_LENGTH;
    const val = typeof source[key] === 'string' ? sanitizeText(source[key], maxLen) : '';
    el.textContent = val;
  }
  syncSection5Visibility();
}

function saveLocalDraft(fields) {
  try {
    localStorage.setItem(LOCAL_DRAFT_KEY, JSON.stringify(fields));
  } catch {
    // Ignore storage quota errors
  }
}

function loadLocalDraft() {
  try {
    const raw = localStorage.getItem(LOCAL_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function markDirty() {
  const current = collectFields();
  saveLocalDraft(current);
  const serialized = JSON.stringify(current);
  isDirty = serialized !== lastSavedSnapshot;
  updateSaveButton();
  if (isDirty) {
    setStatus(currentUser ? 'មានការកែប្រែមិនទាន់រក្សាទុក' : 'រក្សាទុកបណ្តោះអាសន្នក្នុងម៉ាស៊ីន', 'warn');
  } else if (currentUser) {
    setStatus('បានរក្សាទុករួចរាល់', 'ok');
  }
}

function updateSaveButton() {
  if (!ui.saveBtn) return;
  ui.saveBtn.disabled = isSaving || !currentUser;
  ui.saveBtn.textContent = isSaving ? 'កំពុងរក្សាទុក...' : 'រក្សាទុកលើ Cloud';
}

function updateAuthUI() {
  if (!ui.authBtn || !ui.userLabel) return;
  if (!authReady) {
    ui.authBtn.disabled = true;
    ui.userLabel.textContent = 'កំពុងផ្ទុក...';
    return;
  }
  ui.authBtn.disabled = false;
  if (currentUser) {
    ui.userLabel.textContent = currentUser.displayName || currentUser.email || 'បានចូលគណនី';
    ui.authBtn.textContent = 'ចាកចេញ';
  } else {
    ui.userLabel.textContent = 'មិនទាន់ចូលគណនី';
    ui.authBtn.textContent = 'ចូលដោយ Google';
  }
  updateSaveButton();
}

async function loadFromCloud(user) {
  const docPath = `${COLLECTION_NAME}/${user.uid}`;
  setStatus('កំពុងទាញយកទិន្នន័យពី Cloud...', 'neutral');
  try {
    const snap = await getDoc(doc(db, COLLECTION_NAME, user.uid));
    if (snap.exists()) {
      const data = snap.data();
      const cloudFields = data && typeof data.fields === 'object' ? data.fields : {};
      applyFields(cloudFields);
      saveLocalDraft(cloudFields);
      lastSavedSnapshot = JSON.stringify(collectFields());
      isDirty = false;
      updateSaveButton();
      setStatus('បានទាញយកទិន្នន័យពី Cloud រួចរាល់', 'ok');
    } else {
      const local = collectFields();
      lastSavedSnapshot = '{}';
      isDirty = Object.keys(local).length > 0;
      updateSaveButton();
      setStatus(
        isDirty
          ? 'មិនទាន់មានទិន្នន័យលើ Cloud — ចុច "រក្សាទុកលើ Cloud"'
          : 'រួចរាល់សម្រាប់បំពេញទិន្នន័យ',
        isDirty ? 'warn' : 'neutral'
      );
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, docPath);
    const isOffline = error?.code === 'unavailable' || error?.code === 'not-found' || String(error?.message || '').includes('offline');
    setStatus(friendlyErrorMessage(error), isOffline ? 'warn' : 'error');
  }
}

async function saveToCloud() {
  if (!currentUser || isSaving) return;
  const fields = collectFields();
  const serialized = JSON.stringify(fields);
  if (serialized === lastSavedSnapshot) {
    isDirty = false;
    setStatus('គ្មានការកែប្រែថ្មីសម្រាប់រក្សាទុកទេ', 'ok');
    return;
  }

  const docPath = `${COLLECTION_NAME}/${currentUser.uid}`;
  isSaving = true;
  updateSaveButton();
  setStatus('កំពុងរក្សាទុក...', 'neutral');

  try {
    await setDoc(
      doc(db, COLLECTION_NAME, currentUser.uid),
      {
        ownerId: currentUser.uid,
        fields,
        updatedAt: serverTimestamp(),
      }
    );
    lastSavedSnapshot = serialized;
    isDirty = false;
    saveLocalDraft(fields);
    setStatus('បានរក្សាទុកលើ Cloud រួចរាល់', 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
    setStatus(friendlyErrorMessage(error), 'error');
  } finally {
    isSaving = false;
    updateSaveButton();
  }
}

async function handleAuthClick() {
  if (!authReady) return;
  if (currentUser) {
    try {
      await signOut(auth);
      setStatus('បានចាកចេញពីគណនី', 'neutral');
    } catch (error) {
      setStatus(friendlyErrorMessage(error), 'error');
    }
    return;
  }

  try {
    setStatus('កំពុងភ្ជាប់ Google...', 'neutral');
    await signInWithPopup(auth, googleProvider);
  } catch (error) {
    setStatus(friendlyErrorMessage(error), 'error');
  }
}

function clearAllFields() {
  applyFields({});
  saveLocalDraft({});
  isDirty = JSON.stringify({}) !== lastSavedSnapshot;
  updateSaveButton();
  if (ui.confirmBar) ui.confirmBar.hidden = true;
  setStatus(
    currentUser ? 'បានសម្អាតទិន្នន័យ — ចុច "រក្សាទុកលើ Cloud" ដើម្បីរក្សា' : 'បានសម្អាតទិន្នន័យក្នុងម៉ាស៊ីន',
    'warn'
  );
}

function init() {
  wireEditableFields();

  const draft = loadLocalDraft();
  if (draft) {
    applyFields(draft);
    if (Object.keys(collectFields()).length > 0) {
      setStatus('បានផ្ទុកទិន្នន័យបណ្តោះអាសន្នពីម៉ាស៊ីន', 'neutral');
    }
  }

  ui.authBtn?.addEventListener('click', handleAuthClick);
  ui.saveBtn?.addEventListener('click', saveToCloud);
  ui.printBtn?.addEventListener('click', () => window.print());
  ui.clearBtn?.addEventListener('click', () => {
    if (ui.confirmBar) ui.confirmBar.hidden = !ui.confirmBar.hidden;
  });
  ui.confirmNo?.addEventListener('click', () => {
    if (ui.confirmBar) ui.confirmBar.hidden = true;
  });
  ui.confirmYes?.addEventListener('click', clearAllFields);

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (currentUser) saveToCloud();
    }
  });

  window.addEventListener('beforeunload', (event) => {
    if (isDirty && currentUser) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  initAiAssistant();

  onAuthStateChanged(auth, (user) => {
    authReady = true;
    currentUser = user;
    updateAuthUI();
    if (user) {
      loadFromCloud(user);
    }
  });
}

function isSafeHttpUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function setAiMessage(el, message, tone = 'neutral') {
  if (!el) return;
  el.textContent = message;
  el.dataset.tone = tone;
}

function renderSafeTextOutput(container, text) {
  if (!container) return;
  container.replaceChildren();
  const lines = String(text || '').split('\n');
  let listEl = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      listEl = null;
      continue;
    }
    if (line.startsWith('- ') || line.startsWith('• ')) {
      if (!listEl) {
        listEl = document.createElement('ul');
        container.appendChild(listEl);
      }
      const li = document.createElement('li');
      li.textContent = line.slice(2).trim();
      listEl.appendChild(li);
    } else {
      listEl = null;
      const p = document.createElement('p');
      p.textContent = line;
      container.appendChild(p);
    }
  }
  container.hidden = container.childNodes.length === 0;
}

function renderSources(container, sources) {
  if (!container) return;
  container.replaceChildren();
  const valid = Array.isArray(sources) ? sources.filter((s) => s?.url && isSafeHttpUrl(s.url)) : [];
  if (valid.length === 0) {
    container.hidden = true;
    return;
  }
  const heading = document.createElement('strong');
  heading.textContent = 'ប្រភពយោងពី Google Search៖';
  container.appendChild(heading);

  for (const src of valid) {
    const a = document.createElement('a');
    a.href = src.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = src.title || src.url;
    container.appendChild(a);
  }
  container.hidden = false;
}

function getSchoolContext() {
  const getVal = (key) => sanitizeText(fieldMap.get(key)?.textContent || '', 160);
  return {
    district: getVal('d_0'),
    schoolName: getVal('d_1') || getVal('school_line'),
    schoolCode: getVal('d_2'),
    phone: getVal('d_3'),
    village: getVal('d_5'),
    commune: getVal('d_6'),
    province: 'បន្ទាយមានជ័យ',
  };
}

function collectKpiRows() {
  const rows = [];
  let rowIndex = 0;
  document.querySelectorAll('table.kpi tbody tr').forEach((tr) => {
    if (tr.classList.contains('band')) return;
    const cells = tr.querySelectorAll('td');
    const no = sanitizeText(cells[0]?.textContent || '', 20);
    const label = sanitizeText(cells[1]?.textContent || '', 220);
    if (tr.classList.contains('sub-ind') && label) {
      rows.push({ rowIndex, no, label });
    }
    rowIndex++;
  });
  return rows;
}

function initAiAssistant() {
  const openBtn = document.getElementById('aop-ai-btn');
  const closeBtn = document.getElementById('ai-close-btn');
  const backdrop = document.getElementById('ai-backdrop');
  const drawer = document.getElementById('ai-drawer');
  const tabSearch = document.getElementById('ai-tab-search');
  const tabDraft = document.getElementById('ai-tab-draft');
  const panelSearch = document.getElementById('ai-panel-search');
  const panelDraft = document.getElementById('ai-panel-draft');

  const searchInput = document.getElementById('ai-search-input');
  const searchBtn = document.getElementById('ai-search-btn');
  const useResearchBtn = document.getElementById('ai-use-research-btn');
  const searchStatus = document.getElementById('ai-search-status');
  const searchOutput = document.getElementById('ai-search-output');
  const searchSources = document.getElementById('ai-search-sources');

  const sectionSelect = document.getElementById('ai-section-select');
  const draftInput = document.getElementById('ai-draft-input');
  const researchWrap = document.getElementById('ai-research-wrap');
  const researchNotes = document.getElementById('ai-research-notes');
  const draftSearchToggle = document.getElementById('ai-draft-search-toggle');
  const draftBtn = document.getElementById('ai-draft-btn');
  const insertBtn = document.getElementById('ai-insert-btn');
  const copyBtn = document.getElementById('ai-copy-btn');
  const draftStatus = document.getElementById('ai-draft-status');
  const draftOutput = document.getElementById('ai-draft-output');
  const draftSources = document.getElementById('ai-draft-sources');

  if (!drawer || !openBtn) return;

  let lastResearchText = '';
  let lastDraftText = '';
  let lastDraftSection = 'intro';
  let lastKpiSuggestions = [];

  function setDrawerOpen(open) {
    drawer.hidden = !open;
    if (backdrop) backdrop.hidden = !open;
  }

  function switchTab(mode) {
    const isSearch = mode === 'search';
    tabSearch?.classList.toggle('is-active', isSearch);
    tabDraft?.classList.toggle('is-active', !isSearch);
    tabSearch?.setAttribute('aria-selected', String(isSearch));
    tabDraft?.setAttribute('aria-selected', String(!isSearch));
    if (panelSearch) panelSearch.hidden = !isSearch;
    if (panelDraft) panelDraft.hidden = isSearch;
  }

  openBtn.addEventListener('click', () => setDrawerOpen(true));
  closeBtn?.addEventListener('click', () => setDrawerOpen(false));
  backdrop?.addEventListener('click', () => setDrawerOpen(false));
  tabSearch?.addEventListener('click', () => switchTab('search'));
  tabDraft?.addEventListener('click', () => switchTab('draft'));

  document.querySelectorAll('.ai-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      if (searchInput) searchInput.value = chip.dataset.query || '';
      runSearch();
    });
  });

  async function runSearch() {
    const query = (searchInput?.value || '').trim();
    if (!query) {
      setAiMessage(searchStatus, 'សូមបញ្ចូលពាក្យគន្លឹះ ឬសំណួរសម្រាប់ស្វែងរក។', 'warn');
      return;
    }
    if (searchBtn) searchBtn.disabled = true;
    if (useResearchBtn) useResearchBtn.hidden = true;
    setAiMessage(searchStatus, 'កំពុងស្វែងរកព័ត៌មានតាម Google Search...', 'neutral');
    if (searchOutput) searchOutput.hidden = true;
    if (searchSources) searchSources.hidden = true;

    try {
      const resp = await fetch('/api/ai/research', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, schoolContext: getSchoolContext() }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(data.error || `HTTP ${resp.status}`);
      }
      lastResearchText = data.text || '';
      renderSafeTextOutput(searchOutput, lastResearchText);
      renderSources(searchSources, data.sources);
      if (useResearchBtn && lastResearchText) useResearchBtn.hidden = false;
      setAiMessage(searchStatus, 'រកឃើញព័ត៌មានរួចរាល់', 'ok');
    } catch (error) {
      setAiMessage(searchStatus, error instanceof Error ? error.message : 'មានបញ្ហាក្នុងការស្វែងរក', 'error');
    } finally {
      if (searchBtn) searchBtn.disabled = false;
    }
  }

  async function runDraft() {
    const section = sectionSelect?.value || 'intro';
    const instruction = (draftInput?.value || '').trim();
    const notes = (researchNotes?.value || '').trim();
    const useSearch = Boolean(draftSearchToggle?.checked);

    if (section === 'custom' && !instruction) {
      setAiMessage(draftStatus, 'សូមបញ្ចូលសេចក្តីណែនាំសម្រាប់សំណើផ្ទាល់ខ្លួន។', 'warn');
      return;
    }

    if (draftBtn) draftBtn.disabled = true;
    if (insertBtn) insertBtn.hidden = true;
    if (copyBtn) copyBtn.hidden = true;
    if (draftOutput) draftOutput.hidden = true;
    if (draftSources) draftSources.hidden = true;
    setAiMessage(draftStatus, 'AI កំពុងរៀបចំខ្លឹមសារផែនការ...', 'neutral');

    try {
      const payload = {
        section,
        instruction,
        researchNotes: notes,
        useSearch,
        schoolContext: getSchoolContext(),
      };
      if (section === 'fill_kpi') {
        payload.kpiRows = collectKpiRows();
      }

      const resp = await fetch('/api/ai/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(data.error || `HTTP ${resp.status}`);
      }

      lastDraftSection = section;

      if (section === 'fill_kpi') {
        lastKpiSuggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
        lastDraftText = lastKpiSuggestions
          .map((item) => `- ជួរទី ${item.rowIndex + 1}: ឯកតា "${item.unit}" | ចំណុចដៅ "${item.target}"`)
          .join('\n');
        renderSafeTextOutput(draftOutput, lastDraftText || 'គ្មានសំណើថ្មីទេ។');
        if (insertBtn && lastKpiSuggestions.length > 0) {
          insertBtn.textContent = 'បំពេញចូលតារាង KPI (ក្រឡាទទេ)';
          insertBtn.hidden = false;
        }
        if (copyBtn && lastDraftText) copyBtn.hidden = false;
        setAiMessage(draftStatus, `បានស្នើតម្លៃ KPI ចំនួន ${lastKpiSuggestions.length} សូចនាករ`, 'ok');
      } else {
        lastKpiSuggestions = [];
        lastDraftText = data.text || '';
        renderSafeTextOutput(draftOutput, lastDraftText);
        renderSources(draftSources, data.sources);
        if (insertBtn && section !== 'custom' && lastDraftText) {
          insertBtn.textContent = 'បញ្ចូលក្នុងឯកសារ';
          insertBtn.hidden = false;
        }
        if (copyBtn && lastDraftText) copyBtn.hidden = false;
        setAiMessage(draftStatus, 'បានបង្កើតខ្លឹមសាររួចរាល់', 'ok');
      }
    } catch (error) {
      setAiMessage(draftStatus, error instanceof Error ? error.message : 'មានបញ្ហាក្នុងការសរសេរផែនការ', 'error');
    } finally {
      if (draftBtn) draftBtn.disabled = false;
    }
  }

  function insertDraftIntoDocument() {
    if (lastDraftSection === 'intro') {
      const box = fieldMap.get('intro_ai');
      if (!box) return;
      box.textContent = sanitizeText(lastDraftText, MAX_LONG_FIELD_LENGTH);
      markDirty();
      setAiMessage(draftStatus, 'បានបញ្ចូលក្នុង «១. សេចក្តីផ្តើម» រួចរាល់', 'ok');
      box.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    if (lastDraftSection === 'activities') {
      const sec5Body = fieldMap.get('sec5_ai');
      if (!sec5Body) return;
      sec5Body.textContent = sanitizeText(lastDraftText, MAX_LONG_FIELD_LENGTH);
      syncSection5Visibility();
      markDirty();
      setAiMessage(draftStatus, 'បានបង្កើត «៥. សកម្មភាពអនុវត្ត» នៅទំព័រទី ១១ រួចរាល់', 'ok');
      document.getElementById('sec-5-ai')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }

    if (lastDraftSection === 'status' || lastDraftSection === 'challenges') {
      const keys = lastDraftSection === 'status'
        ? ['b_0', 'b_1', 'b_2', 'b_3']
        : ['b_4', 'b_5', 'b_6', 'b_7', 'b_8'];
      const bullets = lastDraftText
        .split('\n')
        .map((line) => line.replace(/^[-•*]\s*/, '').trim())
        .filter(Boolean);
      const targets = keys.map((k) => fieldMap.get(k)).filter(Boolean);
      const empties = targets.filter((el) => !el.textContent.trim());
      const slots = empties.length > 0 ? empties : targets;
      let used = 0;

      for (let i = 0; i < slots.length && i < bullets.length; i++) {
        const value = i === slots.length - 1 && bullets.length > slots.length
          ? bullets.slice(i).join(' ។ ')
          : bullets[i];
        slots[i].textContent = sanitizeText(value, MAX_FIELD_LENGTH);
        used++;
      }
      markDirty();
      setAiMessage(draftStatus, `បានបញ្ចូល ${used} បន្ទាត់ក្នុងឯកសារ`, 'ok');
      slots[0]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    if (lastDraftSection === 'fill_kpi') {
      let filled = 0;
      for (const item of lastKpiSuggestions) {
        const unitEl = fieldMap.get(`k_${item.rowIndex}_2`);
        const targetEl = fieldMap.get(`k_${item.rowIndex}_4`);
        if (unitEl && !unitEl.textContent.trim() && item.unit) {
          unitEl.textContent = sanitizeText(item.unit, 40);
          filled++;
        }
        if (targetEl && !targetEl.textContent.trim() && item.target) {
          targetEl.textContent = sanitizeText(item.target, 60);
          filled++;
        }
      }
      markDirty();
      setAiMessage(
        draftStatus,
        filled > 0
          ? `បានបំពេញក្រឡា KPI ចំនួន ${filled} ក្រឡា (មិនប៉ះពាល់ទិន្នន័យចាស់)`
          : 'ក្រឡា KPI ទាំងអស់មានទិន្នន័យរួចហើយ',
        filled > 0 ? 'ok' : 'warn'
      );
      document.getElementById('sec-4')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  searchBtn?.addEventListener('click', runSearch);
  searchInput?.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') runSearch();
  });

  useResearchBtn?.addEventListener('click', () => {
    if (researchNotes) researchNotes.value = lastResearchText;
    if (researchWrap) researchWrap.hidden = !lastResearchText;
    switchTab('draft');
    setAiMessage(draftStatus, 'បានយកព័ត៌មានស្រាវជ្រាវមកប្រើសម្រាប់សរសេរផែនការ', 'ok');
  });

  draftBtn?.addEventListener('click', runDraft);
  insertBtn?.addEventListener('click', insertDraftIntoDocument);
  copyBtn?.addEventListener('click', async () => {
    if (!lastDraftText) return;
    try {
      await navigator.clipboard.writeText(lastDraftText);
      setAiMessage(draftStatus, 'បានចម្លងខ្លឹមសាររួចរាល់', 'ok');
    } catch {
      setAiMessage(draftStatus, 'មិនអាចចម្លងដោយស្វ័យប្រវត្តិបានទេ', 'warn');
    }
  });
}

init();
