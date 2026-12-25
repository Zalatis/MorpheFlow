'use strict';

// Loaded after app.js, before any direct, group or shared Obtainium export.
// MicroG-RE 8 uses the Morphe namespace. Existing phone installs keep their old ID.
MICROG_RE.package = 'app.morphe.android.gms';

// Shares are managed by the self-hosted portal. Only /packages/<slug> is public.
globalThis.obtainiumShares = (() => {
  const el = id => document.getElementById(id);
  const panel = el('obtainium-shares');
  const editor = el('share-editor');
  const input = el('share-name');
  const save = el('share-save');
  const list = el('share-list');
  const url = slug => location.origin + '/packages/' + slug;
  let editing = null;
  let available = false;
  let timer, check = 0, refresh = 0, saving = false;

  async function api(path = '', method = 'GET', body) {
    const response = await fetch('/api/obtainium-packages' + path, {
      method, cache:'no-store',
      headers: body ? {'Content-Type':'application/json'} : {},
      body: body && JSON.stringify(body)
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(typeof data?.detail === 'string' ? data.detail : 'Could not load packages (HTTP ' + response.status + ').');
    return data;
  }

  function status(message, error = false) {
    el('share-status').textContent = message;
    el('share-status').classList.toggle('share-error', error);
  }
  function selectionChanged() {
    save.disabled = saving || !available || !obtainiumSelectedApps.size;
    el('share-new').disabled = saving || !obtainiumSelectedApps.size;
    save.textContent = (editing ? 'Save changes' : 'Create link') + ' (' + obtainiumSelectedApps.size + ')';
  }
  function closeEditor() {
    clearTimeout(timer);
    check++;
    editing = null;
    available = false;
    input.value = '';
    editor.hidden = true;
    el('share-new').hidden = false;
    status('');
    selectionChanged();
  }
  function reset() {
    panel.hidden = !state.config?.supports_patch_files;
    closeEditor();
    refresh++;
    list.hidden = true;
    list.replaceChildren();
    el('share-manage').setAttribute('aria-expanded', 'false');
    el('share-prefix').textContent = url('');
  }

  function validate() {
    const slug = input.value.trim();
    const ticket = ++check;
    clearTimeout(timer);
    available = false;
    selectionChanged();
    if (!slug) return status('');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(slug)) return status('Start with a letter or number. No spaces or special characters except _ and -.', true);
    if (slug.toLowerCase() === editing?.toLowerCase()) {
      available = true;
      status('Editing ' + url(editing));
      return selectionChanged();
    }
    status('Checking availability…');
    timer = setTimeout(async () => {
      try {
        const result = await api('/' + slug + '/available');
        if (ticket !== check) return;
        available = result.available;
        status(available ? 'Name available' : 'This name is already taken.', !available);
        selectionChanged();
      } catch (err) {
        if (ticket === check) status(err.message, true);
      }
    }, 250);
  }
  function start(item) {
    if (saving) return;
    editing = item?.slug || null;
    if (item) {
      const known = new Set(getObtainiumApps().map(a => a.package || a.package_name));
      const ids = item.apps.map(a => a.package).filter(pkg => known.has(pkg));
      if (ids.length !== item.apps.length && !confirm('Some apps have been removed from the dashboard. Continue editing with the remaining apps?')) return closeEditor();
      obtainiumSelectedApps = new Set(ids);
      el('obtainium-search-input').value = obtainiumFilterQuery = '';
      setObtainiumSourceMode(item.mode);
    }
    editor.hidden = false;
    el('share-new').hidden = true;
    el('share-title').textContent = editing ? 'Edit package · change the selection above or rename the link' : 'New package';
    input.value = editing || '';
    validate();
    input.focus();
    input.select();
  }

  function button(label, action) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'btn-micro';
    node.textContent = label;
    node.onclick = action;
    return node;
  }
  async function showList() {
    const ticket = ++refresh;
    list.hidden = false;
    el('share-manage').setAttribute('aria-expanded', 'true');
    list.textContent = 'Loading packages…';
    try {
      const items = await api();
      if (ticket !== refresh) return;
      list.textContent = items.length ? '' : 'No shared packages yet.';
      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'share-row';
        const link = document.createElement('a');
        link.href = url(item.slug);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = item.slug + ' (' + item.apps.length + ')';
        link.title = item.apps.map(a => a.name).join(', ');
        const copy = button('Copy link', async () => {
          try {
            await navigator.clipboard.writeText(link.href);
            showToast('Package link copied.', 'success');
          } catch { prompt('Copy this link', link.href); }
        });
        const remove = button('Delete', async () => {
          if (saving || !confirm('Delete ' + item.slug + '? The shared link will stop working. Installed apps are unaffected.')) return;
          try {
            await api('/' + item.slug, 'DELETE');
            if (editing === item.slug) closeEditor();
            status('Deleted ' + item.slug + '.');
            await showList();
          } catch (err) { status(err.message, true); }
        });
        remove.classList.add('share-error');
        row.append(link, copy, button('Edit', () => start(item)), remove);
        list.append(row);
      }
    } catch (err) { if (ticket === refresh) list.textContent = err.message; }
  }

  editor.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled) return;
    const slug = input.value.trim();
    const mode = obtainiumSourceMode;
    const apps = [...obtainiumSelectedApps].map(pkg => {
      const {name, additionalSettings} = buildObtainiumAppPayload(pkg);
      return {package:pkg, name, additionalSettings};
    });
    saving = true;
    input.disabled = el('share-cancel').disabled = true;
    selectionChanged();
    try {
      await api(editing ? '/' + editing : '', editing ? 'PUT' : 'POST',
        {slug, mode, apps, repo:mode === 'github' ? getObtainiumRepoSlug() : ''});
      closeEditor();
      status('Link ready · ' + url(slug));
      await showList();
    } catch (err) {
      status(err.message, true);
    } finally {
      saving = false;
      input.disabled = el('share-cancel').disabled = false;
      selectionChanged();
    }
  };
  input.oninput = validate;
  el('share-cancel').onclick = closeEditor;
  el('share-new').onclick = () => start(null);
  el('share-manage').onclick = () => {
    if (list.hidden) return showList();
    refresh++;
    list.hidden = true;
    el('share-manage').setAttribute('aria-expanded','false');
  };
  return {reset, selectionChanged};
})();
