'use strict';

// KazeXor chooses the GmsCore package at patch time, independently of the Photos clone ID.
(() => {
  const pkg = 'com.google.android.apps.photos';
  const repo = 'https://github.com/k4z3x0r/kazexor-patches';
  const patch = 'GmsCore / MicroG-RE support';
  const variants = {
    morphe_gms: 'Morphe GmsCore (app.morphe.android.gms)',
    microg_re: 'ReVanced GmsCore (app.revanced.android.gms)',
    original_microg: 'Original MicroG ROM (signature spoofing)'
  };

  function runtimeField(item) {
    const field = document.createElement('div');
    field.className = 'prov-patch-desc';
    field.textContent = 'MicroG runtime variant';
    const select = document.createElement('select');
    select.className = 'form-input';
    select.dataset.photosRuntime = '';
    select.setAttribute('aria-label', field.textContent);
    select.style.cssText = 'display:block;width:100%;min-width:0;margin-top:0.35rem';
    // The Store may only know the enabled flag. Never replace an unseen saved value.
    const saved = item.options?.microgVariant;
    if (!Object.hasOwn(variants, saved)) {
      select.add(new Option('Keep saved value or patch default', '', true, true));
      select.options[0].disabled = true;
    }
    for (const [value, label] of Object.entries(variants)) {
      select.add(new Option(label, value, false, value === saved));
    }
    field.append(select);
    return {field, select};
  }

  // Overview's Patch Manager has its own draft and two independently filtered lists.
  // Keep one selector above both lists so search and bulk actions cannot recreate it.
  const modal = document.getElementById('modal-applied-patches');
  const slot = document.getElementById('applied-photos-runtime');
  if (modal && slot) {
    new MutationObserver(() => {
      slot.hidden = true;
      slot.replaceChildren();
      if (!modal.classList.contains('open') || currentAppliedPkg !== pkg) return;
      const item = [...currentManagePatchesState.values()].find(p =>
        p.name === patch && mfRepoKey(p.repo) === repo);
      if (!item) return;
      const {field, select} = runtimeField(item);
      slot.append(field);
      slot.hidden = false;
      select.onchange = () => {
        if (currentManagePatchesState.get(item.key) !== item) return;
        item.options = {...item.options, microgVariant: select.value};
        if (!item.enabled) toggleManagePatch(item.key, true);
      };
      // The manager loads only switches into its draft. Read the saved variant
      // for display without overwriting an edit made while the request was in flight.
      mfReadOptions(pkg, currentAppliedBundles, mfConnected(pkg)).then(files => {
        const saved = files[item.repo]?.patches?.[patch]?.options?.microgVariant;
        if (slot.contains(select) && !item.options && Object.hasOwn(variants, saved)) {
          select.value = saved;
        }
      }).catch(() => { /* Keep the neutral placeholder if the options are unavailable. */ });
    }).observe(modal, {attributes:true, attributeFilter:['class']});
  }

  function render(container, drawer) {
    const draft = drawer ? null : storePatchDraft;
    if ((drawer ? currentDrawerPkg : draft?.pkg) !== pkg) return;
    const items = drawer ? currentDrawerPatchesState : draft.items;
    const selector = drawer ? 'input[data-drawer-patch-key]' : 'input[data-store-patch]';
    for (const checkbox of container.querySelectorAll(selector)) {
      const key = drawer ? checkbox.dataset.drawerPatchKey : checkbox.dataset.storePatch;
      const item = items.get(key);
      if (item?.name !== patch || mfRepoKey(item.repo) !== repo) continue;
      const row = checkbox.closest('.prov-patch-item');
      if (!row || row.querySelector('[data-photos-runtime]')) continue;

      const {field, select} = runtimeField(item);
      select.onchange = () => {
        if (!drawer && (draft !== storePatchDraft || draft.saving)) return;
        item.options = {...item.options, microgVariant: select.value};
        if (!item.enabled) {
          if (drawer) toggleDrawerPatch(key, true);
          else {
            item.enabled = true;
            updateStorePatchSelection();
          }
        }
        if (!drawer) {
          for (const peer of document.querySelectorAll('[data-store-patch]')) {
            if (peer.dataset.storePatch !== key) continue;
            const other = peer.closest('.prov-patch-item')?.querySelector('[data-photos-runtime]');
            if (other) other.value = select.value;
          }
        }
      };
      (drawer ? row : row.querySelector('.prov-patch-content')).append(field);
    }
  }

  // Both pickers replace their patch rows when the source or filter changes.
  for (const id of ['drawer-body-content', 'store-details-patches-container', 'prov-patches-container']) {
    const container = document.getElementById(id);
    if (!container) continue;
    const drawer = id === 'drawer-body-content';
    new MutationObserver(records => {
      if (records.some(r => Array.from(r.addedNodes).some(n =>
        n.nodeType === 1 && (n.matches('.prov-patch-item') || n.querySelector('.prov-patch-item'))))) {
        render(container, drawer);
      }
    }).observe(container, {childList:true, subtree:true});
    render(container, drawer);
  }
})();
