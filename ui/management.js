import { vaultSession } from './session.js';

// A textarea presents CRLF and CR as LF. Keep raw line endings in the
// draft, and map browser selection offsets back to that original string.
const lineBreak = /[\r\n]/;
const normalizeLines = text => text.replace(/\r\n?/g, '\n');
function rawOffset(text, position) {
  let raw = 0;
  for (let display = 0; display < position && raw < text.length; display++, raw++) {
    if (text[raw] === '\r' && text[raw + 1] === '\n') raw++;
  }
  return raw;
}
function updateMultiline(raw, before, after, selection) {
  let start = 0, end = before.length, nextEnd = after.length;
  // Prefer the edit's selection when it explains the change (including repeated text).
  if (selection) {
    const [a, b] = selection;
    const delta = after.length - before.length;
    const candidates = [[a, b], [a + delta, b], [a, b - delta]];
    for (const [left, right] of candidates) {
      const tail = right + delta;
      if (left < 0 || right < left || right > before.length || tail < left || tail > after.length) continue;
      if (before.slice(0, left) === after.slice(0, left) && before.slice(right) === after.slice(tail)) {
        return raw.slice(0, rawOffset(raw, left)) + after.slice(left, tail) + raw.slice(rawOffset(raw, right));
      }
    }
  }
  while (start < end && start < nextEnd && before[start] === after[start]) start++;
  while (end > start && nextEnd > start && before[end - 1] === after[nextEnd - 1]) { end--; nextEnd--; }
  return raw.slice(0, rawOffset(raw, start)) + after.slice(start, nextEnd) + raw.slice(rawOffset(raw, end));
}
/** Operator-facing vault. Sensitive inputs live in this mount; the local session lives in scoped module memory. */
export function mountManagement({ sharedActions, root, detailRoot = null, api, section = 'credentials', runtimeScope, modId, setDraft, navigate, confirm }) {
  const abort = new AbortController();
  const session = vaultSession(runtimeScope, modId);
  let draftScope = null, lastError = '', authGeneration = 0;
  let live = true, status, records = [], templates = [], agents = [], knownAssignedIds = new Set(), selected = null, busy = false, loadGeneration = 0;
  function clearManagementState() {
    records = []; templates = []; agents = []; knownAssignedIds.clear(); selected = null;
    draftScope = null; publishDraft();
    content?.replaceChildren(); detailRoot?.replaceChildren();
  }
  function invalidateManagementState() {
    authGeneration++; loadGeneration++;
    clearManagementState();
  }
  const el = (tag, text, className) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (className) n.className = className; return n; };
  const button = (text, fn, className) => { const n = el('button', text, className || 'secondary'); n.style.justifySelf = 'start'; n.type = 'button'; n.addEventListener('click', fn); return n; };
  const label = (text, input) => { const n = el('label', text, 'field'); n.append(input); return n; };
  const input = (type = 'text') => { const n = el('input'); n.type = type; return n; };
  const notice = el('p', '', 'settings-status'); notice.setAttribute('role', 'status');
  const view = el('div', null, 'gss-settings settings-stack');
  // Module-specific details use the host's tokens; the host owns layout and shared controls.
  const style = el('style');
  style.textContent = `.gss-masked-value{-webkit-text-security:disc;text-security:disc}
.gss-settings .gss-field-value textarea{box-sizing:border-box;width:100%;min-width:0;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--surface-input);color:var(--text);resize:vertical}
.gss-settings .gss-field-value textarea[hidden]{display:none}
.settings-fidgit .settings-content-standard .profile-document-selector.gss-credential-list{display:grid;grid-template-columns:minmax(0,1fr);overflow:visible}
.gss-backup-file::file-selector-button{margin-right:10px;padding:6px 10px;border:1px solid var(--line);border-radius:4px;background:var(--surface-hover,var(--surface-input));color:var(--text);font:inherit;font-weight:600;cursor:pointer}.gss-backup-file:hover::file-selector-button{border-color:var(--accent-border)}`;
  view.append(style);
  const content = el('div', null, 'settings-stack'); view.append(content, notice); root.replaceChildren(view);
  const unsubscribe = session.subscribe(() => { if (!live) return; invalidateManagementState(); void load(); });
  const message = (text, error = false) => { lastError = error ? text : ''; notice.textContent = text; notice.setAttribute('role', error ? 'alert' : 'status'); notice.className = error ? 'settings-request-error' : 'settings-status'; };
  const err = e => {
    if (e?.message === 'invalid_value_unicode') return 'Protected values must contain valid Unicode text. Replace the unsupported character and save again.';
    if (e?.message === 'backup_quarantined_records') return 'Backup not created: the vault contains a quarantined credential. No records were skipped.';
    if (e?.message === 'record_quarantined') return 'This credential is quarantined. Its saved data was not changed.';
    return e?.message || 'Request failed';
  };
  async function request(path, options = {}) {
    if (!live) throw new DOMException('Vault view closed.', 'AbortError');
    const headers = { ...options.headers };
    const sentToken = session.current();
    const sentGeneration = authGeneration;
    if (sentToken) headers['X-GSS-Session'] = sentToken;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    try {
      const result = await api(path, { ...options, headers, signal: abort.signal });
      if (path === '/status') {
        if (session.current() !== sentToken) return request('/status');
        session.observe(result, sentToken);
      }
      if (!['/status', '/login', '/bootstrap'].includes(path) && sentGeneration !== authGeneration) throw new DOMException('Vault session changed. Retry after unlocking.', 'AbortError');
      return result;
    } catch (e) {
      if ((e?.status === 401 || e?.statusCode === 401) && path !== '/login' && path !== '/bootstrap') {
        session.invalidate(sentToken);
        clearManagementState();
      }
      throw e;
    }
  }
  const write = (path, method, body) => request(path, { method, body: JSON.stringify(body) });
  function publishDraft() {
    if (!live || typeof setDraft !== 'function') return;
    const scope = draftScope;
    setDraft({ dirty: Boolean(scope?.dirty()), busy,
      save: async () => live && !busy && scope === draftScope && (!scope?.dirty() || scope.save()),
      discard: () => discardDraft(scope) });
  }
  function discardDraft(scope) {
    if (!live || busy || scope !== draftScope || !scope?.dirty()) return;
    message('');
    render();
  }
  function bindDraft(form, snapshot, save, action, discard, command) {
    const baseline = snapshot();
    const dirty = () => snapshot() !== baseline;
    const scope = { dirty, save, changed };
    draftScope = scope;
    function changed() {
      if (!live || draftScope !== scope) return;
      const edited = dirty();
      action.disabled = discard.disabled = busy || !edited;
      if (command) command.disabled = busy || edited;
      publishDraft();
    }
    discard.addEventListener('click', () => discardDraft(scope));
    form.addEventListener('input', changed);
    form.addEventListener('change', changed);
    changed();
    return changed;
  }
  function controlsDisabled(disabled) {
    for (const surface of [root, detailRoot]) {
      for (const control of surface?.querySelectorAll?.('input, select, textarea, button') ?? []) control.disabled = disabled;
    }
  }
  async function operation(action, success) {
    if (!live || busy) return false;
    busy = true; controlsDisabled(true); publishDraft(); message('Working…');
    try { await action(); if (!live) return false; if (lastError) message(`${success} ${lastError}`, true); else message(success); return true; }
    catch (e) { if (live) message(err(e), true); return false; }
    finally { if (live) { busy = false; controlsDisabled(false); draftScope?.changed?.(); publishDraft(); } }
  }
  const guarded = proceed => {
    if (!live || busy) return;
    navigate(() => { if (live && !busy) proceed(); });
  };
  function logoutButton() {
    return button('Log out', () => guarded(() => void operation(async () => {
      const token = session.current();
      try { await request('/logout', { method: 'POST' }); }
      finally { session.invalidate(token); if (live) await load(); }
    }, 'Logged out.')), 'secondary');
  }
  function locked() {
    content.className = 'setting-section settings-stack';
    content.replaceChildren(el('h2', 'Unlock vault'));
    const first = status.authMode === 'local' && !status.initialized;
    if (first) content.append(el('p', 'First visitor on this trusted network can claim the vault. Isolate the service until the intended operator sets its password. Minimum 12 characters.'));
    else content.append(el('p', status.authMode === 'core' ? 'Sign in to Burrow with a verified operator login to manage this vault.' : 'Unlock this vault with its local password. Sessions stay in memory and expire after one hour.'));
    if (status.authMode !== 'local') return;
    const form = el('form', null, 'settings-form settings-stack'), password = input('password'); password.required = true; password.minLength = first ? 12 : 1; password.autocomplete = first ? 'new-password' : 'current-password';
    form.append(label(first ? 'Set vault password' : 'Vault password', password));
    let confirm;
    if (first) { confirm = input('password'); confirm.required = true; confirm.minLength = 12; confirm.autocomplete = 'new-password'; form.append(label('Confirm password', confirm)); }
    const submit = el('button', first ? 'Claim vault' : 'Unlock vault', 'primary'); submit.type = 'submit'; form.append(submit); content.append(form);
    form.addEventListener('submit', async e => {
      e.preventDefault(); if (busy) return;
      if (confirm && password.value !== confirm.value) { message('Passwords do not match.', true); return; }
      const secret = password.value; password.value = ''; if (confirm) confirm.value = '';
      submit.disabled = true;
      await operation(async () => { const result = await write(first ? '/bootstrap' : '/login', 'POST', { password: secret }); if (!live) return; session.set(result); await load(); }, 'Vault unlocked.');
      if (live) submit.disabled = false;
    });
  }
  async function load() {
    const generation = ++loadGeneration;
    const current = () => live && generation === loadGeneration;
    try {
      const nextStatus = await request('/status'); if (!current()) return;
      status = nextStatus;
      if (!status.authenticated || !session.authenticated()) { clearManagementState(); locked(); return; }
      const [r, t, a] = await Promise.all([request('/records'), request('/templates'), request('/agents')]);
      if (!current() || !session.authenticated()) return;
      records = r.records; templates = t.templates; agents = Array.isArray(a) ? a : a.agents || [];
      knownAssignedIds = new Set(r.knownAssignedAgentIds || []);
      if (selected && !records.some(record => record.id === selected)) selected = null;
      render(); return true;
    } catch (e) { if (current()) { clearManagementState(); content.replaceChildren(el('h2', 'Vault unavailable'), button('Retry', () => void load())); message(`Could not load vault: ${err(e)}`, true); } }
  }
  function render() {
    draftScope = null; publishDraft();
    content.className = 'settings-stack';
    if (!session.authenticated()) { clearManagementState(); return; }
    if (section === 'backup') {
      content.replaceChildren();
      detailRoot?.replaceChildren();
      extras(content, detailRoot);
      if (status.authMode === 'local') content.append(logoutButton());
      return;
    }
    const sidebar = el('section', null, 'setting-section settings-stack');
    sidebar.append(el('h2', 'Credentials'));
    // Use the native compact selector, including its active outline and label.
    const list = el('div', null, 'profile-document-selector gss-credential-list');
    list.setAttribute('aria-label', 'Credentials');
    if (!records.length) list.append(el('p', section === 'sharing' ? 'No credentials to share yet. Create one under Credentials first.' : 'No credentials yet. Create one to get started.', 'settings-empty'));
    for (const record of records) {
      const b = button(null, () => {
        if (!session.authenticated()) { clearManagementState(); return; }
        if (selected === record.id) return;
        guarded(() => { selected = record.id; render(); });
      }, selected === record.id ? 'gss-credential active' : 'gss-credential');
      b.setAttribute('aria-pressed', String(selected === record.id));
      b.style.justifySelf = 'stretch';
      b.style.overflowWrap = 'anywhere'; b.style.whiteSpace = 'normal';
      b.append(el('strong', record.name));
      if (record.quarantined) b.append(el('span', ' · Quarantined'));
      list.append(b);
    }
    sidebar.append(list);
    if (status.authMode === 'local') sidebar.append(logoutButton());
    const panel = el('div', null, 'settings-stack');
    const record = records.find(r => r.id === selected);
    if (section === 'sharing' && record) access(panel, record);
    else if (section === 'credentials') editor(panel, record);
    else {
      const empty = el('section', null, 'setting-section');
      empty.append(el('h2', 'Select a credential'), el('p', 'Choose a credential to manage agent access.', 'settings-empty'));
      panel.append(empty);
    }
    content.replaceChildren(panel);
    if (detailRoot) detailRoot.replaceChildren(sidebar);
    else {
      const fallback = el('details', null, 'settings-disclosure');
      fallback.open = !record;
      fallback.append(el('summary', 'Choose a credential'), sidebar);
      content.replaceChildren(fallback, panel);
    }
  }
  function editor(panel, record) {
    const form = el('form', null, 'setting-section'); form.append(el('h2', record ? 'Edit credential' : 'New credential'));
    const body = el('div', null, 'settings-form settings-stack'); form.append(body);
    const name = input(); name.required = true; name.maxLength = 256; name.value = record?.name || '';
    const template = el('select'); for (const t of templates) { const option = el('option', t.id.replaceAll('-', ' ')); option.value = t.id; template.append(option); } template.value = record?.template || templates[0]?.id || 'custom';
    const basics = el('div', null, 'settings-field-pair'); basics.append(label('Credential name (public)', name), label('Credential template', template)); body.append(basics);
    const serviceUrl = input('url'); serviceUrl.value = record?.serviceUrl || ''; serviceUrl.autocomplete = 'off';
    body.append(label('Service URL (public, optional)', serviceUrl));
    const fields = el('div', null, 'settings-stack'); body.append(el('h3', 'Fields'), el('p', record
      ? 'Blank keeps the protected value, even when renamed. If the type changes, enter a new value or select Clear protected value.'
      : 'Public fields are visible to authorized agents. Protected fields are write-only.', 'settings-help'), fields);
    // Only persisted protected rows get an origin; the editable key is not their identity.
    let draft = record ? record.fields.map(f => ({
      name: f.name, type: f.type, protected: f.protected,
      ...(f.protected ? { protectedOrigin: { name: f.name, type: f.type } } : { value: f.value }),
    })) : templates.find(t => t.id === template.value)?.fields.map(f => ({ ...f })) || [];
    function captureFields() {
      for (const field of draft) {
        if (!field._nodes) continue;
        const { fieldName, fieldType, protectedBox, clear, captureValue } = field._nodes;
        field.name = fieldName.value;
        field.type = fieldType.value;
        field.protected = protectedBox.checked;
        if (!clear?.checked) captureValue();
        field.clear = clear?.checked || false;
      }
    }
    let changed = () => {};
    function drawFields() {
      fields.replaceChildren();
      for (const [index, field] of draft.entries()) {
        const row = el('div', null, 'settings-field-pair');
        const fieldName = input(); fieldName.value = field.name; fieldName.required = true; fieldName.maxLength = 128;
        const fieldType = el('select'); for (const type of ['text','url','username','credential','secret','token','password','private-key']) { const opt = el('option', type); opt.value = type; fieldType.append(opt); } fieldType.value = field.type;
        const protectedBox = input('checkbox'); protectedBox.checked = field.protected;
        field.editValue ??= field.value ?? '';
        const masked = field.protected && (field.type === 'private-key' || lineBreak.test(field.editValue));
        const reveal = masked && field.keyVisible;
        const multiline = !field.protected || masked;
        const value = multiline ? el('textarea') : input('password');
        if (multiline) value.rows = 2;
        if (field.protected) { value.autocomplete = 'off'; value.spellcheck = false; }
        if (masked && !reveal) {
          value.className = 'gss-masked-value';
          // Never display a masked draft as plain text if CSS masking is unavailable.
          if (globalThis.CSS && !CSS.supports('-webkit-text-security', 'disc')) value.hidden = true;
        }
        let display, selection;
        const renderValue = text => { value.value = text; display = value.value; selection = null; };
        const captureValue = () => {
          if (value.value !== display) {
            field.editValue = multiline && display === normalizeLines(field.editValue)
              ? updateMultiline(field.editValue, display, value.value, selection) : value.value;
            display = value.value;
          }
          selection = null;
        };
        renderValue(field.editValue);
        value.addEventListener('beforeinput', e => {
          if (!multiline && typeof e.data === 'string' && lineBreak.test(e.data)) {
            e.preventDefault(); message('This protected field accepts one line in the editor.', true); return;
          }
          if (multiline) selection = [value.selectionStart, value.selectionEnd];
        });
        for (const event of ['paste', 'drop']) value.addEventListener(event, e => {
          const text = (e.clipboardData ?? e.dataTransfer)?.getData('text/plain');
          if (!text || !lineBreak.test(text) || value.readOnly) return;
          e.preventDefault();
          if (!multiline || event === 'drop') {
            message(multiline ? 'Paste multiline values instead of dropping them.' : 'This protected field accepts one line in the editor.', true);
            return;
          }
          captureValue();
          const [start, end] = [value.selectionStart, value.selectionEnd];
          renderValue(field.editValue = field.editValue.slice(0, rawOffset(field.editValue, start)) + text + field.editValue.slice(rawOffset(field.editValue, end)));
          const caret = start + normalizeLines(text).length;
          value.setSelectionRange(caret, caret);
          changed();
        });
        const origin = field.protected && field.protectedOrigin;
        const hint = origin ? (origin.type === field.type ? 'Blank keeps value' : 'Enter a new value or clear') : field.protected && record ? 'Enter a value' : '';
        value.placeholder = hint;
        const valueLabel = label(reveal ? 'Field value (visible while editing)' : 'Field value', value);
        valueLabel.className += ' gss-field-value';
        row.append(label('Field key (public)', fieldName), label('Field type', fieldType), valueLabel);
        if (masked) row.append(button(field.type === 'private-key'
          ? (reveal ? 'Mask private key' : 'Enter multiline key (visible)')
          : (reveal ? 'Mask value' : 'Show multiline draft'), () => { captureFields(); field.keyVisible = !field.keyVisible; drawFields(); }));
        let clear;
        if (origin) {
          clear = input('checkbox'); clear.checked = field.clear || false;
          const syncClear = () => {
            value.readOnly = clear.checked;
            value.placeholder = clear.checked ? 'Will be cleared' : hint;
            renderValue(clear.checked ? '' : field.editValue);
          };
          clear.addEventListener('input', () => { if (clear.checked) captureValue(); syncClear(); });
          syncClear();
          const clearLabel = el('label', null, 'settings-checkbox-row'); clearLabel.append(clear, el('span', 'Clear protected value')); row.append(clearLabel);
        }
        const toggle = el('label', null, 'settings-checkbox-row'); toggle.append(protectedBox, el('span', 'Protected (write-only)')); row.append(toggle);
        row.append(button('Remove field', () => { captureFields(); draft.splice(index, 1); drawFields(); })); fields.append(row);
        field._nodes = { fieldName, fieldType, protectedBox, value, clear, captureValue };
        fieldType.addEventListener('change', () => { captureFields(); field.keyVisible = false; drawFields(); });
        protectedBox.addEventListener('change', () => { captureFields(); field.keyVisible = false; drawFields(); });
      }
      changed();
    }
    drawFields();
    template.addEventListener('change', () => { if (record) { message('Changing a template retains the existing fields; adjust fields explicitly.'); changed(); return; } draft = templates.find(t => t.id === template.value)?.fields.map(f => ({ ...f })) || []; drawFields(); });
    body.append(button('Add field', () => { captureFields(); draft.push({ name: '', type: 'text', protected: false }); drawFields(); }));
    const actions = el('div', null, 'model-actions'), save = el('button', 'Save changes', 'primary');
    const discard = el('button', 'Discard', 'secondary'); discard.type = 'button';
    save.type = 'submit'; if (sharedActions !== true) actions.append(discard, save);
    if (record) actions.append(button('Create another credential', () => guarded(() => { selected = null; render(); })));
    if (record) {
      const danger = el('div', null, 'settings-danger-actions');
      danger.append(button('Delete credential', async () => {
        if (!live || busy) return;
        const confirmationGeneration = authGeneration;
        busy = true; controlsDisabled(true); publishDraft();
        let accepted = false;
        try { accepted = await confirm({ title: 'Delete credential?', message: `Permanently delete “${record.name}”? Existing references will be revoked and unsaved edits discarded.`, confirmLabel: 'Delete credential', tone: 'danger' }); }
        finally { if (live) { busy = false; controlsDisabled(false); draftScope?.changed?.(); publishDraft(); } }
        if (!accepted || !live || confirmationGeneration !== authGeneration) return;
        await operation(async () => { await write(`/records/${encodeURIComponent(record.id)}`, 'DELETE', { version: record.version }); if (!live) return; selected = null; draftScope = null; await load(); }, 'Credential deleted.');
      }, 'danger'));
      body.append(actions, danger);
    }
    if (!record) body.append(actions);
    async function saveCredential() {
      if (!live || busy) return false;
      if (draftScope?.save !== saveCredential || !draftScope.dirty()) return false;
      if (form.reportValidity && !form.reportValidity()) return false;
      captureFields();
      const fieldData = draft.map(f => ({ name: f.name.trim(), type: f.type, protected: f.protected }));
      if (new Set(fieldData.map(f => f.name)).size !== fieldData.length || fieldData.some(f => !f.name)) { message('Each field needs a unique name.', true); return false; }
      for (const [index, next] of fieldData.entries()) {
        const f = draft[index], origin = f.protectedOrigin, value = f.editValue ?? '';
        if (!next.protected) next.value = value;
        else if (origin && f.clear) next.clear = true;
        else if (value !== '' || !record) next.value = value;
        else if (origin?.type === next.type) {
          if (origin.name !== next.name) next.preserveFrom = origin.name;
        } else {
          message(origin ? `Enter a new value for “${next.name}” or choose Clear protected value.` : `Enter a value for the new protected field “${next.name}”.`, true);
          f._nodes.value.focus?.();
          return false;
        }
      }
      save.disabled = true;
      const saved = await operation(async () => {
        const result = await write(record ? `/records/${encodeURIComponent(record.id)}` : '/records', record ? 'PUT' : 'POST', { ...(record ? { version: record.version } : {}), name: name.value.trim(), serviceUrl: serviceUrl.value.trim(), template: template.value, fields: fieldData, acl: record?.acl || { mode: 'none', agents: [], active: true } });
        if (!live) return; selected = result.record.id; draftScope = null; publishDraft(); await load();
      }, 'Credential saved. Protected values cannot be viewed here.');
      return saved;
    }
    form.addEventListener('submit', e => { e.preventDefault(); if (sharedActions !== true) return saveCredential(); });
    changed = bindDraft(form, () => {
      captureFields();
      return JSON.stringify([name.value, serviceUrl.value, template.value, draft.map(f => [f.name, f.type, f.protected, f.editValue, f.clear, f.protectedOrigin?.name])]);
    }, saveCredential, save, discard);
    panel.append(form);
  }
  function access(panel, record) {
    const box = el('section', null, 'setting-section settings-stack'); box.append(el('h2', `Agent access · ${record.name}`), el('p', record.acl.active ? 'Explicit access is independent of Burrow tool grants.' : 'Restored assignment inactive. Save or discard edits before using Regrant access. Saving does not reactivate access.', 'settings-help'));
    if (record.quarantined) {
      box.replaceChildren(el('h2', `Agent access · ${record.name}`), el('p', 'Quarantined. Agent access cannot be granted.', 'settings-help'));
      panel.append(box);
      return;
    }
    const mode = el('select'); for (const [value, text] of [['none', 'No agents'], ['agents', 'Selected agents'], ['all', 'All agents']]) { const option = el('option', text); option.value = value; mode.append(option); } mode.value = record.acl.mode; box.append(label('Access scope', mode));
    const choices = el('div', null, 'settings-stack');
    choices.setAttribute('role', 'group'); choices.setAttribute('aria-label', 'Agent choices');
    const chosen = new Map(); const disabledIds = new Set(agents.filter(agent => agent.enabled === false).map(agent => agent.id));
    for (const agent of agents) { if (agent.enabled === false) continue; const checkbox = input('checkbox'); checkbox.checked = record.acl.agents.includes(agent.id); chosen.set(agent.id, checkbox); const item = el('label', null, 'settings-checkbox-row'); item.append(checkbox, el('span', agent.name || agent.id)); choices.append(item); }
    const unavailable = record.acl.agents.filter(id => !chosen.has(id) && !disabledIds.has(id));
    const hidden = unavailable.filter(id => knownAssignedIds.has(id));
    const stale = unavailable.filter(id => !knownAssignedIds.has(id));
    const retained = record.acl.agents.filter(id => disabledIds.has(id)).concat(record.acl.active ? hidden : []);
    if (retained.length) choices.append(el('p', 'Some saved assignments are not shown in the picker. They are kept when saving Selected agents.', 'settings-help'));
    if (!record.acl.active && hidden.length) choices.append(el('p', 'Assignments filtered out of the agent directory will not be regranted.', 'settings-help'));
    for (const id of stale) choices.append(el('p', `${id} · unavailable; saving access removes this stale ID`, 'settings-help'));
    const empty = el('p', 'No agents selected.', 'settings-help'); choices.append(empty);
    box.append(choices);
    const selectedIds = () => [...chosen].filter(([, checkbox]) => checkbox.checked).map(([id]) => id)
      .concat(retained);
    const sync = () => {
      choices.hidden = mode.value !== 'agents';
      choices.style.display = choices.hidden ? 'none' : '';
      empty.hidden = selectedIds().length > 0;
    };
    mode.addEventListener('change', sync);
    for (const checkbox of chosen.values()) checkbox.addEventListener('input', sync);
    sync();
    function writeAccess(active) {
      const acl = { mode: mode.value, agents: mode.value === 'agents' ? selectedIds() : [], active };
      return operation(async () => {
        await write(`/records/${encodeURIComponent(record.id)}/acl`, 'PUT', { version: record.version, acl });
        if (!live) return;
        draftScope = null; publishDraft(); await load();
      }, active ? 'Agent access saved.' : 'Assignment saved. Access remains inactive.');
    }
    function saveAccess() {
      if (draftScope?.save !== saveAccess || !draftScope.dirty()) return false;
      return writeAccess(record.acl.active);
    }
    const actions = el('div', null, 'model-actions');
    const save = button('Save changes', saveAccess, 'primary');
    const discard = el('button', 'Discard', 'secondary'); discard.type = 'button';
    if (sharedActions !== true) actions.append(discard, save);
    // Navigation Save must never implicitly reactivate a restored assignment.
    let command;
    if (!record.acl.active || stale.length) {
      command = button(record.acl.active ? 'Remove unavailable assignments' : 'Regrant access', () => {
        if (draftScope?.save !== saveAccess || draftScope.dirty()) return false;
        return writeAccess(true);
      });
      actions.append(command);
    }
    box.append(actions); panel.append(box);
    bindDraft(box, () => JSON.stringify([mode.value, mode.value === 'agents' ? selectedIds() : []]), saveAccess, save, discard, command);
  }
  function extras(container, restoreContainer = null) {
    const portability = el('section', null, 'setting-section settings-stack'); portability.append(el('h2', 'Encrypted backup'));
    portability.append(el('p', 'Choose a separate backup passphrase (at least 12 characters). Keep the downloaded file and passphrase somewhere safe. Backups do not include this installation’s login password or audit history.', 'settings-help'));
    const pass = input('password'); pass.minLength = 12; pass.autocomplete = 'new-password'; portability.append(label('Backup passphrase', pass));
    portability.append(button('Download encrypted backup', () => {
      if (pass.value.length < 12) { message('Backup passphrase must be at least 12 characters.', true); return; }
      const phrase = pass.value; pass.value = '';
      void operation(async () => {
        const { backup } = await write('/backup', 'POST', { passphrase: phrase }); if (!live) return;
        const url = URL.createObjectURL(new Blob([backup], { type: 'application/json' }));
        try { const link = el('a'); link.href = url; link.download = 'goblin-secret-store-backup.json'; link.style.display = 'none'; view.append(link); link.click(); link.remove(); } finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
      }, 'Encrypted backup downloaded.');
    }, 'primary'));
    const restore = el('section', null, 'setting-section settings-stack'); restore.append(el('h2', 'Restore backup'));
    restore.append(el('p', 'Restore permanently replaces every current credential. All restored agent assignments will be inactive until you explicitly regrant them, including assignments to matching IDs. The current login password remains unchanged.', 'settings-help'));
    const file = input('file'); file.className = 'gss-backup-file'; file.accept = '.json,application/json'; restore.append(label('Encrypted backup file', file));
    const restorePass = input('password'); restorePass.autocomplete = 'off'; restore.append(label('Backup passphrase', restorePass));
    const confirm = input(); confirm.autocomplete = 'off'; restore.append(label('Type RESTORE to replace all credentials', confirm));
    restore.append(button('Replace credentials from backup', () => {
      if (!file.files?.[0] || !restorePass.value || confirm.value !== 'RESTORE') { message('Choose a backup, enter its passphrase, and type RESTORE.', true); return; }
      if (!live || busy || !session.authenticated()) return;
      const confirmationToken = session.current(), confirmationGeneration = authGeneration;
      const phrase = restorePass.value, selectedFile = file.files[0]; restorePass.value = ''; confirm.value = ''; file.value = '';
      void operation(async () => {
        const backup = await selectedFile.text();
        // Reading the file can outlive the unlock that authorized replacement.
        if (!live || !session.authenticated() || session.current() !== confirmationToken || authGeneration !== confirmationGeneration) {
          throw new DOMException('Vault session changed. Confirm the restore again after unlocking.', 'AbortError');
        }
        await write('/restore', 'POST', { backup, passphrase: phrase });
        selected = null; await load();
      }, 'Restore completed. Regrant agent access explicitly.');
    }, 'danger')); container.append(portability); (restoreContainer || container).append(restore);
  }
  content.replaceChildren(el('p', 'Loading vault…'));
  void load();
  return () => { if (typeof setDraft === 'function') setDraft(null); live = false; unsubscribe(); abort.abort(); clearManagementState(); root.replaceChildren(); };
}
