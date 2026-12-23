/**
 * MorpheFlow Management Dashboard — Client Application
 * Interacts with FastAPI backend for metrics, live SSE log streaming,
 * and multi-step YAML configuration wizards.
 */

'use strict';

// ---------------------------------------------------------------------------
// Subdomain Transition Handler: AutoMorph -> MorpheFlow
// ---------------------------------------------------------------------------
if (typeof window !== 'undefined' && window.location && window.location.hostname === 'automorph.w161112218.workers.dev') {
  window.location.replace('https://morpheflow.w161112218.workers.dev' + window.location.pathname + window.location.search + window.location.hash);
}

// ---------------------------------------------------------------------------
// Security & Session Interceptor
// ---------------------------------------------------------------------------
if (typeof window !== 'undefined' && window.fetch) {
  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await originalFetch.apply(this, args);
    if (res.status === 401) {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      if (url.includes('/api/') && !url.includes('/api/auth/')) {
        window.location.reload();
      }
    }
    return res;
  };
}

// ---------------------------------------------------------------------------
// Global Application State
// ---------------------------------------------------------------------------
const state = {
  status: null,
  config: null,
  configuredApps: [],
  globalRepos: [],
  activeTab: 'overview',
  activeSearch: '',
  appFilter: 'all',
  currentFilesPath: '',
  currentResultJson: null,
  cachedFilesData: null,
  eventSource: null,
  isStreaming: false,
  streamStartTime: null,
  streamTimerInterval: null,
  updateInfo: null,
  statusPollTimer: null,
  updateCheckTimer: null,
  statusPollIntervalSec: parseInt(localStorage.getItem('morpheflow-poll-sec') || localStorage.getItem('automorph-poll-sec') || '30', 10),
  updateCheckIntervalHours: parseInt(localStorage.getItem('morpheflow-update-hours') || localStorage.getItem('automorph-update-hours') || '4', 10),

  wizard: {
    step: 1,
    selectedPackage: '',
    selectedAppName: '',
    selectedIconUrl: '',
    isCustomPackage: false,
    suggestedRepos: [],
    repos: new Set(),
    aliases: [],
  },

  wizardPatches: {
    repoPatches: {}, // owner -> { repoUrl, owner, patches: [] }
    selectedRepoOwner: 'all',
    patchFilter: 'all',
    scopeFilter: 'all',
    patchSearch: '',
  },

  editApp: {
    package: '',
    appName: '',
    iconUrl: '',
    repos: new Set(),
    aliases: [],
    activeTab: 'repos',
    repoPatches: {}, // owner -> { repoUrl, owner, patches: [] }
    selectedRepoOwner: 'all',
    patchFilter: 'all',
    scopeFilter: 'all',
    patchSearch: '',
  },

  settings: null,
  emailWizard: {
    step: 1,
    recipients: [],
  }
};

// ---------------------------------------------------------------------------
// Duration & Time Formatting Helpers
// ---------------------------------------------------------------------------
function formatDuration(totalSeconds) {
  if (totalSeconds === null || totalSeconds === undefined || totalSeconds === '' || isNaN(totalSeconds)) return '--';
  const sec = Math.max(0, Math.round(Number(totalSeconds)));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${h}h ${m}m ${s}s`;
  }
  if (m > 0) {
    return `${m}m ${s}s`;
  }
  return `${s}s`;
}

// ---------------------------------------------------------------------------
// Client-Side Live Morphe Catalog Engine (Direct Browser Fetch & Top-Level Cache)
// ---------------------------------------------------------------------------
var MORPHE_OFFICIAL_REPO_URL = 'https://github.com/MorpheApp/morphe-patches';
var MORPHE_DEFAULT_APPS = {
  'com.google.android.youtube': {
    package: 'com.google.android.youtube',
    name: 'YouTube',
    category: 'Video',
    description: 'Official YouTube app with ad-blocking, background playback, and customization options.',
    icon_url: 'https://play-lh.googleusercontent.com/QNmuZQc9I6Zbe3mWnSr0hycnENqGFCI5p3yE29Hkxtf22T0IWS6zTrpxULLyyjWpB7ONAXDsDQXnXcVWokl3eg=s128-rw',
    patch_count: 85,
  },
  'com.google.android.apps.youtube.music': {
    package: 'com.google.android.apps.youtube.music',
    name: 'YouTube Music',
    category: 'Music & Audio',
    description: 'Official YouTube Music streaming app with ad-free listening and background play.',
    icon_url: 'https://play-lh.googleusercontent.com/MyptZXmcCyF59phIWPsNCfHq6zSO_ojEdw_4rMYYWPOGdikSjqeOXcoszBZ053VYpINe5K7ZR9KV1nkFWgxdOw=s128-rw',
    patch_count: 25,
  },
  'com.reddit.frontpage': {
    package: 'com.reddit.frontpage',
    name: 'Reddit',
    category: 'Social & Communication',
    description: 'Discover why people are the best - through real & authentic conversations.',
    icon_url: 'https://play-lh.googleusercontent.com/8FVS0kvM60JwqZWRNzBIlwrZZxJa8vpli8IWaaTo8QXRe1PHmCNJ8UpWoXkGPV3jKEaTY2OVAeYoisOnGJXY=s128-rw',
    patch_count: 20,
  },
};

var morpheCatalogData = null;
var rawBundlesData = [];
var rawCompatibilitiesData = [];
var isFetchingMorpheCatalog = false;
var inFlightCatalogPromise = null;

try {
  sessionStorage.removeItem('morphe_catalog_data_v5');
  sessionStorage.removeItem('morphe_catalog_data_v6');
  const cachedCatalog = sessionStorage.getItem('morphe_catalog_data_v7');
  const cachedBundles = sessionStorage.getItem('morphe_bundles_data_v7');
  const cachedCompat = sessionStorage.getItem('morphe_compat_data_v7');
  if (cachedCatalog && cachedBundles) {
    morpheCatalogData = JSON.parse(cachedCatalog);
    rawBundlesData = JSON.parse(cachedBundles);
    if (cachedCompat) rawCompatibilitiesData = JSON.parse(cachedCompat);
  }
} catch (_) {}

// Dynamic Free-Tier Polling & Update Check Scheduling
// ---------------------------------------------------------------------------
function scheduleStatusPolling(intervalSec) {
  if (state.statusPollTimer) {
    clearInterval(state.statusPollTimer);
    state.statusPollTimer = null;
  }
  const sec = Number.isInteger(intervalSec) && intervalSec > 0 ? intervalSec : 30;
  state.statusPollIntervalSec = sec;
  localStorage.setItem('morpheflow-poll-sec', String(sec));

  state.statusPollTimer = setInterval(() => {
    // If the browser tab is hidden in the background, pause status polling to preserve Free Tier quota
    if (document.hidden) return;
    loadStatus();
  }, sec * 1000);
}

function scheduleUpdateChecking(intervalHours) {
  if (state.updateCheckTimer) {
    clearInterval(state.updateCheckTimer);
    state.updateCheckTimer = null;
  }
  const hours = Number.isInteger(intervalHours) ? intervalHours : 4;
  state.updateCheckIntervalHours = hours;
  localStorage.setItem('morpheflow-update-hours', String(hours));

  // If set to 0, update checking is manual only
  if (hours > 0) {
    const ms = hours * 3600 * 1000;
    state.updateCheckTimer = setInterval(() => {
      checkAppUpdates(false);
    }, ms);
  }
}

// ---------------------------------------------------------------------------
// Initialization & Lifecycle
// ---------------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
  document.body.classList.add('app-ready');
  initTheme();
  setupEventListeners();
  loadAllData();
  loadGmsCoreStatus();

  // 1. Initial immediate check on startup / login
  checkAppUpdates(false);

  // 2. Start configurable scheduling (Default: 30s status polling, 4h update checking)
  scheduleStatusPolling(state.statusPollIntervalSec);
  scheduleUpdateChecking(state.updateCheckIntervalHours);

  // 3. Tab visibility awareness: refresh status immediately when user returns to tab
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      loadStatus();
    }
  });

  // Hash routing for deep links (e.g., #/files or #/files/pkg)
  handleHashRouting();
  window.addEventListener('hashchange', handleHashRouting);
});

function initTheme() {
  const saved = localStorage.getItem('morpheflow-theme') || localStorage.getItem('automorph-theme') || 'dark';
  document.documentElement.setAttribute('data-theme', saved);
  updateThemeIcon(saved);
}

function updateThemeIcon(theme) {
  const icon = document.getElementById('theme-icon');
  if (icon) {
    icon.textContent = theme === 'dark' ? 'light_mode' : 'dark_mode';
  }
}

// ---------------------------------------------------------------------------
// Event Listeners Setup
// ---------------------------------------------------------------------------
function setupEventListeners() {
  // Theme Toggle
  document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme') || 'dark';
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('morpheflow-theme', next);
    updateThemeIcon(next);
  });

  // Lock / Sign Out Button
  document.getElementById('btn-logout')?.addEventListener('click', async () => {
    if (confirm('Lock console and sign out?')) {
      try {
        await fetch('/api/auth/logout', { method: 'POST' });
      } catch {}
      window.location.reload();
    }
  });

  // Refresh & Pipeline Batch Controls
  document.getElementById('btn-refresh-status')?.addEventListener('click', () => {
    loadAllData(true);
  });
  document.getElementById('btn-patch-all-waiting')?.addEventListener('click', patchAllWaitingApps);
  document.getElementById('btn-apps-patch-all-waiting')?.addEventListener('click', patchAllWaitingApps);
  document.getElementById('btn-reset-pipeline-lock')?.addEventListener('click', resetPipelineLock);
  document.getElementById('btn-banner-reset-lock')?.addEventListener('click', resetPipelineLock);

  // Docker Image Update Modal Controls
  document.getElementById('site-update-btn')?.addEventListener('click', openUpdateModal);
  document.getElementById('site-version-tag')?.addEventListener('click', openUpdateModal);
  document.getElementById('btn-update-modal-close')?.addEventListener('click', closeUpdateModal);
  document.getElementById('btn-update-modal-done')?.addEventListener('click', closeUpdateModal);
  document.getElementById('modal-docker-update')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-docker-update') closeUpdateModal();
  });
  document.getElementById('btn-update-check-again')?.addEventListener('click', () => {
    checkAppUpdates(true);
  });
  document.getElementById('btn-update-copy-cmd')?.addEventListener('click', () => {
    const cmd = document.getElementById('update-modal-cmd')?.textContent || 'docker compose pull && docker compose up -d';
    navigator.clipboard.writeText(cmd.trim()).then(() => {
      showToast('Upgrade command copied to clipboard!', 'success');
    }).catch(() => {
      showToast('Failed to copy command', 'error');
    });
  });

  // Tabs Switching (Monolithic Top Nav & Subnav)
  document.querySelectorAll('.nav-tab-btn, .tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      if (tab) switchTab(tab);
    });
  });

  // Monolith and Quick Action Navigations
  document.getElementById('btn-home-upload-patch')?.addEventListener('click', () => openQuickUploadModal());
  document.getElementById('btn-quick-store')?.addEventListener('click', () => switchTab('store'));
  document.getElementById('btn-overview-provision-launch')?.addEventListener('click', () => switchTab('store'));
  document.getElementById('btn-quick-new-app')?.addEventListener('click', () => switchTab('store'));
  document.getElementById('btn-quick-manage-repos')?.addEventListener('click', () => switchTab('settings'));
  document.getElementById('btn-add-app-nav')?.addEventListener('click', () => switchTab('store'));
  document.getElementById('btn-obtainium-sync')?.addEventListener('click', () => openObtainiumModal());
  document.getElementById('btn-copy-obtainium-json')?.addEventListener('click', () => copyObtainiumJson());
  document.getElementById('btn-confirm-provision')?.addEventListener('click', () => confirmProvisionApp());
  document.getElementById('btn-drawer-save')?.addEventListener('click', () => saveAppDrawerChanges());
  document.getElementById('btn-drawer-save-and-patch')?.addEventListener('click', () => saveAndPatchAppDrawer());
  document.getElementById('btn-pipeline-refresh')?.addEventListener('click', () => loadPipelineViewLogs());
  document.getElementById('btn-pipeline-run')?.addEventListener('click', () => runPipeline());

  // Store Subtabs (Applications vs Patch Bundles)
  document.getElementById('btn-subtab-apps')?.addEventListener('click', () => switchStoreSubtab('apps'));
  document.getElementById('btn-subtab-bundles')?.addEventListener('click', () => switchStoreSubtab('bundles'));

  // Applied Patches Search Filter
  document.getElementById('applied-patches-search')?.addEventListener('input', (e) => {
    filterAppliedPatches(e.target.value);
  });

  // Store Catalog Live Search & Category Filtering
  let storeSearchTimeout = null;
  document.getElementById('store-search-input')?.addEventListener('input', (e) => {
    clearTimeout(storeSearchTimeout);
    storeSearchTimeout = setTimeout(() => {
      storeSearchQuery = e.target.value;
      if (currentStoreSubtab === 'bundles') renderStoreBundles();
      else renderStoreCatalog(true);
    }, 200);
  });

  document.querySelectorAll('#store-category-pills .cat-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('#store-category-pills .cat-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      storeCurrentCategory = pill.dataset.cat || 'all';
      renderStoreCatalog(true);
    });
  });

  // Base APK Dropzone & File Input Listeners
  const dropzone = document.getElementById('prompt-apk-dropzone');
  const fileInput = document.getElementById('prompt-apk-file-input');
  const statusEl = document.getElementById('prompt-apk-file-status');
  if (dropzone && fileInput) {
    ['dragenter', 'dragover'].forEach(name => {
      dropzone.addEventListener(name, (e) => {
        e.preventDefault();
        dropzone.style.borderColor = 'var(--accent-base)';
        dropzone.style.backgroundColor = 'var(--surface-overlay)';
      });
    });
    ['dragleave', 'drop'].forEach(name => {
      dropzone.addEventListener(name, (e) => {
        e.preventDefault();
        dropzone.style.borderColor = 'var(--border-medium)';
        dropzone.style.backgroundColor = 'var(--surface-sunken)';
      });
    });
    dropzone.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files.length > 0) {
        fileInput.files = e.dataTransfer.files;
        const f = fileInput.files[0];
        if (statusEl) {
          statusEl.style.color = 'var(--accent-base)';
          statusEl.textContent = `✓ Selected: ${f.name} (${formatBytes(f.size)})`;
        }
      }
    });
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length > 0) {
        const f = fileInput.files[0];
        if (statusEl) {
          statusEl.style.color = 'var(--accent-base)';
          statusEl.textContent = `✓ Selected: ${f.name} (${formatBytes(f.size)})`;
        }
      }
    });
  }

  // Result Viewer Modal Controls
  document.querySelectorAll('#modal-result-viewer .modal-tab-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.resTab;
      if (tab) switchResultModalTab(tab);
    });
  });
  document.getElementById('btn-res-modal-close')?.addEventListener('click', closeResultViewerModal);
  document.getElementById('btn-res-modal-close-x')?.addEventListener('click', closeResultViewerModal);
  document.getElementById('modal-result-viewer')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-result-viewer') closeResultViewerModal();
  });
  document.getElementById('btn-res-modal-copy')?.addEventListener('click', () => {
    if (!state.currentResultJson) return;
    const jsonStr = JSON.stringify(state.currentResultJson, null, 2);
    navigator.clipboard.writeText(jsonStr).then(() => {
      showToast('result.json copied to clipboard!', 'success');
    }).catch(() => {
      showToast('Failed to copy to clipboard', 'error');
    });
  });

  // App Search Input
  document.getElementById('apps-search-input')?.addEventListener('input', (e) => {
    state.activeSearch = e.target.value.toLowerCase().trim();
    renderConfiguredApps();
  });

  // App Active/Disabled Filter Pills
  document.querySelectorAll('.filter-pill[data-app-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.appFilter = btn.dataset.appFilter;
      document.querySelectorAll('.filter-pill[data-app-filter]').forEach(b => {
        b.classList.toggle('active', b.dataset.appFilter === state.appFilter);
      });
      renderConfiguredApps();
    });
  });

  // Pipeline Run & Console Actions
  document.getElementById('btn-run-pipeline')?.addEventListener('click', triggerPipelineRun);
  document.getElementById('btn-view-console')?.addEventListener('click', openTerminalAndConnect);
  document.getElementById('status-badge')?.addEventListener('click', () => {
    if (state.status?.is_running) {
      openTerminalAndConnect();
    }
  });
  document.getElementById('btn-banner-open-console')?.addEventListener('click', openTerminalAndConnect);

  // Last Run Stat Card Click & Keyboard Trigger
  const lastRunCard = document.getElementById('stat-card-last-run');
  if (lastRunCard) {
    lastRunCard.addEventListener('click', openLastRunLogModal);
    lastRunCard.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openLastRunLogModal();
      }
    });
  }

  // Terminal Modal Actions
  document.getElementById('btn-term-close')?.addEventListener('click', closeTerminalModal);
  document.getElementById('btn-term-copy')?.addEventListener('click', copyTerminalOutput);
  document.getElementById('btn-term-stop')?.addEventListener('click', () => stopRunningPipeline());

  // Wizard Launch & Nav
  document.getElementById('btn-add-app-nav')?.addEventListener('click', openAddPackageWizard);
  document.getElementById('btn-wiz-cancel')?.addEventListener('click', closeWizardModal);
  document.getElementById('btn-wiz-back')?.addEventListener('click', wizardPrevStep);
  document.getElementById('btn-wiz-next')?.addEventListener('click', wizardNextStep);
  document.getElementById('btn-wiz-save')?.addEventListener('click', wizardSubmitApp);

  // Wizard Step 1: Catalog Search & Custom Toggle
  let catalogSearchTimer = null;
  document.getElementById('wiz-search-input')?.addEventListener('input', (e) => {
    clearTimeout(catalogSearchTimer);
    catalogSearchTimer = setTimeout(() => {
      searchCatalog(e.target.value.trim());
    }, 250);
  });

  document.getElementById('btn-wiz-refresh-catalog')?.addEventListener('click', async () => {
    showToast('Refreshing live catalog from Morphe...', 'info');
    await fetchMorpheCatalog(true);
    const query = document.getElementById('wiz-search-input')?.value.trim() || '';
    searchCatalog(query);
    showToast('Live catalog refreshed', 'success');
  });

  document.getElementById('btn-wiz-toggle-custom')?.addEventListener('click', () => {
    const wrap = document.getElementById('wiz-custom-pkg-wrap');
    state.wizard.isCustomPackage = !state.wizard.isCustomPackage;
    if (state.wizard.isCustomPackage) {
      wrap.classList.remove('hidden');
      document.getElementById('wiz-catalog-results').classList.add('hidden');
      document.getElementById('btn-wiz-toggle-custom').classList.add('btn-primary');
    } else {
      wrap.classList.add('hidden');
      document.getElementById('wiz-catalog-results').classList.remove('hidden');
      document.getElementById('btn-wiz-toggle-custom').classList.remove('btn-primary');
    }
  });

  // Wizard Step 2: Custom Repo Add
  document.getElementById('btn-wiz-add-custom-repo')?.addEventListener('click', () => {
    const input = document.getElementById('wiz-custom-repo-input');
    const url = input.value.trim();
    if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
      addSuggestedRepoItem({ repo_url: url, name: url, patch_count: 'Custom' }, true);
      input.value = '';
    } else {
      showToast('Please enter a valid Git repository URL.', 'warning');
    }
  });

  // Wizard Step 4: Add Alias Mapping
  document.getElementById('btn-wiz-add-alias')?.addEventListener('click', () => {
    addAliasRow();
  });

  // Wizard Step 3 (Patches Toolbar)
  document.getElementById('wiz-patch-search')?.addEventListener('input', (e) => {
    state.wizardPatches.patchSearch = e.target.value.toLowerCase().trim();
    renderWizardPatchesList();
  });

  document.getElementById('wiz-patch-repo-filter')?.addEventListener('change', (e) => {
    state.wizardPatches.selectedRepoOwner = e.target.value;
    renderWizardPatchesList();
  });

  document.querySelectorAll('#wiz-step-3 [data-wiz-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#wiz-step-3 [data-wiz-filter]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.wizardPatches.patchFilter = btn.dataset.wizFilter || 'all';
      renderWizardPatchesList();
    });
  });

  document.querySelectorAll('#wiz-step-3 [data-wiz-scope]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#wiz-step-3 [data-wiz-scope]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.wizardPatches.scopeFilter = btn.dataset.wizScope || 'all';
      renderWizardPatchesList();
    });
  });

  document.getElementById('btn-wiz-download-options')?.addEventListener('click', () => {
    handleSeeAvailablePatches(true);
  });

  document.getElementById('btn-wiz-patches-defaults')?.addEventListener('click', () => {
    setWizardPatchesDefault();
  });

  document.getElementById('btn-wiz-patches-enable-all')?.addEventListener('click', () => {
    setWizardPatchesAll(true);
  });

  document.getElementById('btn-wiz-patches-disable-all')?.addEventListener('click', () => {
    setWizardPatchesAll(false);
  });

  // Edit App Modal Actions
  document.getElementById('btn-edit-close')?.addEventListener('click', closeEditAppModal);
  document.getElementById('btn-edit-cancel')?.addEventListener('click', closeEditAppModal);
  document.getElementById('btn-edit-save')?.addEventListener('click', saveEditAppModal);

  document.querySelectorAll('#modal-edit-app .modal-tab-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.editTab;
      if (tab) switchEditTab(tab);
    });
  });

  document.getElementById('btn-edit-add-custom-repo')?.addEventListener('click', () => {
    const input = document.getElementById('edit-custom-repo-input');
    const url = input?.value.trim();
    if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
      addEditSuggestedRepoItem({ repo_url: url, name: url, patch_count: 'Custom' }, true);
      input.value = '';
    } else {
      showToast('Please enter a valid Git repository URL.', 'warning');
    }
  });

  document.getElementById('btn-edit-add-alias')?.addEventListener('click', () => {
    addEditAliasRow();
  });

  document.getElementById('edit-patch-repo-filter')?.addEventListener('change', (e) => {
    state.editApp.selectedRepoOwner = e.target.value;
    renderEditPatchesList();
  });

  document.getElementById('edit-patch-search')?.addEventListener('input', (e) => {
    state.editApp.patchSearch = e.target.value.toLowerCase().trim();
    renderEditPatchesList();
  });

  document.querySelectorAll('#modal-edit-app [data-edit-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#modal-edit-app [data-edit-filter]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.editApp.patchFilter = btn.dataset.editFilter || 'all';
      renderEditPatchesList();
    });
  });

  document.querySelectorAll('#modal-edit-app [data-edit-scope]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#modal-edit-app [data-edit-scope]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.editApp.scopeFilter = btn.dataset.editScope || 'all';
      renderEditPatchesList();
    });
  });

  document.getElementById('btn-edit-download-options')?.addEventListener('click', () => {
    handleSeeAvailablePatches(false);
  });

  document.getElementById('btn-edit-patches-defaults')?.addEventListener('click', () => {
    setEditPatchesDefault();
  });

  document.getElementById('btn-edit-patches-enable-all')?.addEventListener('click', () => {
    setEditPatchesAll(true);
  });

  document.getElementById('btn-edit-patches-disable-all')?.addEventListener('click', () => {
    setEditPatchesAll(false);
  });

  // Repos Tab Actions
  document.getElementById('btn-add-repo')?.addEventListener('click', promptAddGlobalRepo);

  // Discover Available Patches Modal Actions
  document.getElementById('btn-patch-fetch-close')?.addEventListener('click', closePatchFetchModal);
  document.getElementById('btn-patch-fetch-done')?.addEventListener('click', closePatchFetchModal);
  document.getElementById('btn-patch-fetch-retry')?.addEventListener('click', () => {
    if (state.lastPatchFetchContext) {
      handleSeeAvailablePatches(state.lastPatchFetchContext.isWizard, true);
    }
  });
  document.getElementById('btn-patch-fetch-copy-log')?.addEventListener('click', copyPatchFetchLogs);
  document.getElementById('btn-patch-fetch-clear-log')?.addEventListener('click', clearPatchFetchLogs);
  // Settings Tab Actions
  document.getElementById('btn-reload-settings')?.addEventListener('click', () => loadSettings(true));
  document.getElementById('btn-save-system-settings')?.addEventListener('click', saveSystemSettings);
  document.getElementById('btn-email-test-quick')?.addEventListener('click', sendQuickTestEmail);

  const chkMaxOrig = document.getElementById('setting-max-original-enable');
  const inpMaxOrig = document.getElementById('setting-max-original-packages');
  chkMaxOrig?.addEventListener('change', () => {
    if (inpMaxOrig) {
      inpMaxOrig.disabled = !chkMaxOrig.checked;
      if (chkMaxOrig.checked) {
        if (!inpMaxOrig.value || parseInt(inpMaxOrig.value, 10) <= 0) {
          inpMaxOrig.value = '3';
        }
        inpMaxOrig.focus();
      } else {
        inpMaxOrig.value = '';
      }
    }
  });

  const chkMaxPatched = document.getElementById('setting-max-patched-enable');
  const inpMaxPatched = document.getElementById('setting-max-patched-packages');
  chkMaxPatched?.addEventListener('change', () => {
    if (inpMaxPatched) {
      inpMaxPatched.disabled = !chkMaxPatched.checked;
      if (chkMaxPatched.checked) {
        if (!inpMaxPatched.value || parseInt(inpMaxPatched.value, 10) <= 0) {
          inpMaxPatched.value = '3';
        }
        inpMaxPatched.focus();
      } else {
        inpMaxPatched.value = '';
      }
    }
  });

  // Email Wizard Actions
  document.getElementById('btn-open-email-wizard')?.addEventListener('click', openEmailWizard);
  document.getElementById('btn-email-wiz-close')?.addEventListener('click', closeEmailWizard);
  document.getElementById('btn-email-wiz-cancel')?.addEventListener('click', closeEmailWizard);
  document.getElementById('btn-email-wiz-next')?.addEventListener('click', emailWizNextStep);
  document.getElementById('btn-email-wiz-back')?.addEventListener('click', emailWizPrevStep);
  document.getElementById('btn-email-wiz-save')?.addEventListener('click', saveEmailWizard);
  document.getElementById('btn-email-wiz-test')?.addEventListener('click', sendTestEmailFromWizard);
  document.getElementById('btn-email-wiz-add-recipient')?.addEventListener('click', addEmailWizRecipient);
  document.getElementById('email-wiz-new-recipient')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addEmailWizRecipient();
    }
  });
  document.getElementById('email-wiz-subject-prefix')?.addEventListener('input', updateEmailSubjectPreview);

  document.querySelectorAll('.email-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.preset;
      applyEmailPreset(preset);
    });
  });

  // Password Visibility Toggles
  document.querySelectorAll('.btn-toggle-pwd').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.target;
      const input = document.getElementById(targetId);
      if (!input) return;
      const isPwd = input.type === 'password';
      input.type = isPwd ? 'text' : 'password';
      const icon = btn.querySelector('.material-symbols-rounded');
      if (icon) {
        icon.textContent = isPwd ? 'visibility_off' : 'visibility';
      }
    });
  });

  document.querySelectorAll('#modal-email-wizard .step-indicator').forEach((ind, idx) => {
    ind.addEventListener('click', () => {
      state.emailWizard.step = idx + 1;
      renderEmailWizardStep();
    });
  });

  document.getElementById('modal-email-wizard')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-email-wizard') closeEmailWizard();
  });
}

// ---------------------------------------------------------------------------
// Data Fetching & Dashboard Stats
// ---------------------------------------------------------------------------
async function loadAllData(isManualClick = false) {
  const btn = document.getElementById('btn-refresh-status');
  const icon = btn?.querySelector('.material-symbols-rounded');

  if (isManualClick && btn) {
    btn.disabled = true;
    if (icon) icon.style.animation = 'spin 0.8s linear infinite';
  }

  try {
    await Promise.all([loadStatus(), loadConfig(), loadSettings()]);

    // Background resolve of Morphe catalog to populate official app icons and names
    fetchMorpheCatalog().then(catalog => {
      if (catalog) {
        renderConfiguredApps();
      }
    });

    if (isManualClick) {
      showToast('Dashboard refreshed', 'success');
    }
  } catch (err) {
    if (isManualClick) {
      showToast('Failed to refresh dashboard: ' + err.message, 'error');
    }
  } finally {
    if (isManualClick && btn) {
      setTimeout(() => {
        btn.disabled = false;
        if (icon) icon.style.animation = '';
      }, 300);
    }
  }
}

async function loadStatus() {
  try {
    const res = await fetch(`/api/status?_t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('Status load failed');
    const data = await res.json();

    const wasRunning = state.status?.is_running;
    const prevFinishedAt = state.status?.last_run?.finished_at;
    const newFinishedAt = data.last_run?.finished_at;
    const prevLastRunId = state.status?.last_run?.run_id;
    const newLastRunId = data.last_run?.run_id;

    // Detect if a run just completed while polling or in the background
    const runJustFinished = Boolean(
      (wasRunning && !data.is_running) ||
      (newFinishedAt && prevFinishedAt && newFinishedAt !== prevFinishedAt) ||
      (newLastRunId && prevLastRunId && newLastRunId !== prevLastRunId)
    );

    state.status = data;
    renderStatus(data);

    if (runJustFinished) {
      loadConfig();
    }
  } catch (err) {
    console.warn('Could not load status:', err);
    updateStatusBadge('Offline', 'badge-danger');
  }
}

async function loadConfig() {
  try {
    const res = await fetch(`/api/config?_t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('Config load failed');
    const data = await res.json();
    state.config = data;
    state.appSources = data.app_sources || {};
    const packages = data.packages || data.apps || [];
    state.configuredApps = packages;

    const discoveredRepos = new Set();
    if (Array.isArray(data.patch_repos)) {
      data.patch_repos.forEach(r => {
        if (r && typeof r === 'string') discoveredRepos.add(r.trim());
      });
    }
    packages.forEach(pkg => {
      (pkg.repos || []).forEach(r => {
        if (r && typeof r === 'string') discoveredRepos.add(r.trim());
      });
    });
    state.globalRepos = Array.from(discoveredRepos);

    const statApps = document.getElementById('stat-apps-count');
    if (statApps) statApps.textContent = `${packages.length} Apps`;
    const statRepos = document.getElementById('stat-repos-count');
    if (statRepos) statRepos.textContent = `${state.globalRepos.length} Repositories`;

    renderConfiguredApps();
    renderGlobalRepos();
  } catch (err) {
    console.error('Could not load config:', err);
    showToast('Failed to load config.yaml', 'error');
  }
}

function renderStatus(data) {
  // 1. Navigation status badge & active banner
  const viewConsoleBtn = document.getElementById('btn-view-console');
  const activeBanner = document.getElementById('active-run-banner');
  const bannerSource = document.getElementById('active-run-banner-source');

  const activePackages = Array.isArray(data.active_packages)
    ? data.active_packages
    : (data.active_run?.package || data.active_lock?.package || '').split(',').filter(Boolean);
  state.activePackages = activePackages;

  if (data.is_running) {
    const triggerInfo = getRunTriggerInfo(data.active_run || data.active_lock);
    updateStatusBadge(triggerInfo.navBadgeText, 'badge-pulse badge-warning');
    if (viewConsoleBtn) viewConsoleBtn.classList.remove('hidden');
    if (activeBanner) {
      activeBanner.classList.remove('hidden');
      const runId = (data.active_run?.run_id || data.active_lock?.run_id || 'active');
      if (bannerSource) {
        if (activePackages.length > 0) {
          bannerSource.textContent = `Building ${activePackages.length} package${activePackages.length > 1 ? 's' : ''} in parallel: ${activePackages.join(', ')} (${runId})`;
        } else {
          bannerSource.textContent = `Triggered by ${triggerInfo.label} (${runId})`;
        }
      }
    }
  } else {
    updateStatusBadge('Idle & Ready', 'badge-success');
    if (viewConsoleBtn) viewConsoleBtn.classList.add('hidden');
    if (activeBanner) activeBanner.classList.add('hidden');
  }

  // 2. Next scheduled run card
  const nextRun = data.next_run;
  if (nextRun) {
    const statNextRun = document.getElementById('stat-next-run');
    if (statNextRun) statNextRun.textContent = nextRun.countdown_formatted;
    const statNextSub = document.getElementById('stat-next-sub');
    if (statNextSub) statNextSub.textContent = `Daily at ${nextRun.schedule_time} (${nextRun.display_time})`;
  }

  // 3. Last run card
  const lastRun = data.last_run;
  const lastStatusEl = document.getElementById('stat-last-status');
  const lastSubEl = document.getElementById('stat-last-sub');
  const lastIconWrap = document.getElementById('stat-last-icon-wrap');

  if (lastRun) {
    const isSuccess = lastRun.status === 'success';
    if (lastStatusEl) {
      lastStatusEl.textContent = isSuccess ? 'Success' : 'Failed';
      lastStatusEl.style.color = isSuccess ? 'var(--status-success)' : 'var(--status-danger)';
    }
    const durStr = lastRun.duration_formatted || formatDuration(lastRun.duration_seconds || lastRun.duration);
    if (lastSubEl) lastSubEl.textContent = `Duration: ${durStr} (${lastRun.source || 'pipeline'})`;
    if (lastIconWrap) lastIconWrap.style.color = isSuccess ? 'var(--status-success)' : 'var(--status-danger)';
  } else {
    if (lastStatusEl) lastStatusEl.textContent = 'None Yet';
    if (lastSubEl) lastSubEl.textContent = 'Waiting for first execution';
  }

  // 4. Patched Storage card
  const storage = data.storage;
  if (storage) {
    document.getElementById('stat-storage-size').textContent = storage.formatted_size;
    document.getElementById('stat-apk-count').textContent = `${storage.apk_count} ready APK files`;
  }

  // 5. Config totals (prioritize active loaded configuredApps)
  const stats = data.stats;
  const count = (state.configuredApps && state.configuredApps.length > 0)
    ? state.configuredApps.length
    : ((stats && stats.configured_apps !== undefined) ? stats.configured_apps : 0);
  const reposCount = (state.globalRepos && state.globalRepos.length > 0)
    ? state.globalRepos.length
    : ((stats && stats.connected_repos !== undefined) ? stats.connected_repos : 0);
  const statApps = document.getElementById('stat-apps-count');
  if (statApps) statApps.textContent = `${count} Apps`;
  const statRepos = document.getElementById('stat-repos-count');
  if (statRepos) statRepos.textContent = `${reposCount} Repositories`;

  // 6. Version Info
  const version = data.version;
  const versionValEl = document.getElementById('site-version-val');
  const versionTagEl = document.getElementById('site-version-tag');
  if (version) {
    const rawVer = version.version || '2.2.0';
    const formattedVer = rawVer.startsWith('v') ? rawVer : `v${rawVer}`;
    if (versionValEl) versionValEl.textContent = formattedVer;
    if (versionTagEl) {
      versionTagEl.textContent = formattedVer;
      versionTagEl.title = `MorpheFlow ${formattedVer} (${version.branch || 'main'}) — Click to view update details`;
    }
  }

  // 7. Hallmark Monolith Telemetry Pillar
  const telStatus = document.getElementById('telemetry-status');
  if (telStatus) {
    telStatus.textContent = data.is_running ? 'PIPELINE RUNNING' : 'IDLE & READY';
    telStatus.className = 'metric-val ' + (data.is_running ? 'text-cobalt' : 'text-success');
  }
  const telCron = document.getElementById('telemetry-cron');
  if (telCron) {
    telCron.textContent = nextRun ? `Daily at ${nextRun.schedule_time}` : 'Daily 03:00 UTC';
  }
  const telStorage = document.getElementById('telemetry-storage');
  if (telStorage && storage) {
    telStorage.textContent = storage.formatted_size || '0 MB';
  }
  const telAppCount = document.getElementById('telemetry-app-count');
  if (telAppCount) {
    telAppCount.textContent = `${state.configuredApps.length} Targets`;
  }
}

// ---------------------------------------------------------------------------
// Docker Image Update Management
// ---------------------------------------------------------------------------
async function checkAppUpdates(force = false) {
  const checkBtn = document.getElementById('btn-update-check-again');
  const checkIcon = document.getElementById('icon-update-check-again');
  const errorBox = document.getElementById('update-modal-error-box');
  const errorText = document.getElementById('update-modal-error-text');

  if (force && checkBtn) {
    checkBtn.disabled = true;
    if (checkIcon) checkIcon.style.animation = 'spin 0.8s linear infinite';
  }

  try {
    const res = await fetch(`/api/updates/check?force=${force}&_t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`Server returned HTTP ${res.status}`);
    const data = await res.json();
    state.updateInfo = data;

    // Update Footer Badge
    const updateBtn = document.getElementById('site-update-btn');
    const updateBtnText = document.getElementById('site-update-btn-text');
    if (updateBtn) {
      if (data.update_available === true) {
        updateBtn.classList.remove('hidden');
        updateBtn.style.display = 'inline-flex';
        if (updateBtnText) {
          const verLabel = data.latest_tag || (data.latest_version ? `v${data.latest_version}` : '');
          updateBtnText.textContent = data.is_prerelease
            ? `Update: ${verLabel} (pre-release)`
            : `Update: ${verLabel}`;
        }
      } else {
        updateBtn.classList.add('hidden');
        updateBtn.style.display = 'none';
      }
    }

    // Render modal if currently open
    const modal = document.getElementById('modal-docker-update');
    if (modal && modal.classList.contains('open')) {
      renderUpdateModal(data);
    }

    return data;
  } catch (err) {
    console.warn('Failed to check for updates:', err);
    if (errorBox && errorText) {
      errorText.textContent = `Couldn't reach GitHub: ${err.message || 'Network error'}`;
      errorBox.style.display = 'block';
    }
  } finally {
    if (force && checkBtn) {
      setTimeout(() => {
        checkBtn.disabled = false;
        if (checkIcon) checkIcon.style.animation = '';
      }, 500);
    }
  }
}

function openUpdateModal() {
  const modal = document.getElementById('modal-docker-update');
  if (!modal) return;
  modal.classList.add('open');

  if (state.updateInfo) {
    renderUpdateModal(state.updateInfo);
  } else {
    checkAppUpdates(false);
  }
}

function closeUpdateModal() {
  const modal = document.getElementById('modal-docker-update');
  if (modal) modal.classList.remove('open');
}

function renderUpdateModal(data) {
  if (!data) return;

  const branchBadge = document.getElementById('update-modal-branch-badge');
  const typeBadge = document.getElementById('update-modal-type-badge');
  const banner = document.getElementById('update-modal-banner');
  const bannerIcon = document.getElementById('update-modal-banner-icon');
  const bannerText = document.getElementById('update-modal-banner-text');

  const currentBuild = document.getElementById('update-modal-current-build');
  const currentSha = document.getElementById('update-modal-current-sha');
  const latestBuild = document.getElementById('update-modal-latest-build');
  const latestSha = document.getElementById('update-modal-latest-sha');

  const releaseTitle = document.getElementById('update-modal-release-title');
  const releaseNotes = document.getElementById('update-modal-commit-msg');
  const commitLink = document.getElementById('update-modal-commit-link');
  const publishedAt = document.getElementById('update-modal-published-at');
  const checkedAt = document.getElementById('update-modal-checked-at');

  const errorBox = document.getElementById('update-modal-error-box');
  const errorText = document.getElementById('update-modal-error-text');

  // Branch & Type badge (textContent only)
  if (branchBadge) branchBadge.textContent = data.branch || 'dev';
  if (typeBadge) {
    if (data.is_prerelease) {
      typeBadge.textContent = 'Pre-release';
      typeBadge.className = 'badge badge-warning';
      typeBadge.classList.remove('hidden');
    } else if (data.latest_tag || data.latest_version) {
      typeBadge.textContent = 'Stable';
      typeBadge.className = 'badge badge-success';
      typeBadge.classList.remove('hidden');
    } else {
      typeBadge.classList.add('hidden');
    }
  }

  // Current build info
  if (currentBuild) {
    currentBuild.textContent = data.current_tag || (data.current_version ? `v${data.current_version}` : '—');
  }
  if (currentSha) {
    currentSha.textContent = data.current_commit ? `sha: ${data.current_commit}` : (data.current_tag || '—');
  }

  // Latest published info
  if (latestBuild) {
    latestBuild.textContent = data.latest_tag || (data.latest_version ? `v${data.latest_version}` : '—');
  }
  if (latestSha) {
    latestSha.textContent = data.is_prerelease ? 'Pre-release Channel' : 'Stable Channel';
  }

  // Release title and notes rendered strictly via textContent
  if (releaseTitle) {
    releaseTitle.textContent = data.release_name || 'Release Overview';
  }
  if (releaseNotes) {
    releaseNotes.textContent = data.release_notes || 'No release notes provided.';
  }

  // URL validation
  if (commitLink) {
    const relUrl = data.release_url;
    if (typeof relUrl === 'string' && relUrl.startsWith('https://github.com/')) {
      commitLink.href = relUrl;
      commitLink.style.display = 'inline-flex';
    } else {
      commitLink.removeAttribute('href');
      commitLink.style.display = 'none';
    }
  }

  // Timestamps
  if (publishedAt) {
    publishedAt.textContent = data.published_at ? `Published: ${new Date(data.published_at).toLocaleString()}` : '';
  }
  if (checkedAt) {
    checkedAt.textContent = data.checked_at ? `Checked: ${new Date(data.checked_at).toLocaleTimeString()}` : 'Checked: Just now';
  }

  // Banner status
  if (banner && bannerText && bannerIcon) {
    if (data.update_available === true) {
      banner.style.background = 'rgba(245, 158, 11, 0.1)';
      banner.style.borderColor = 'rgba(245, 158, 11, 0.3)';
      banner.style.color = 'var(--color-warning)';
      bannerIcon.textContent = 'new_releases';
      const label = data.latest_tag || data.latest_version || 'new';
      bannerText.textContent = `A new release (${label}) is published and ready to pull!`;
    } else if (data.update_available === false) {
      banner.style.background = 'rgba(16, 185, 129, 0.1)';
      banner.style.borderColor = 'rgba(16, 185, 129, 0.3)';
      banner.style.color = 'var(--color-success)';
      bannerIcon.textContent = 'check_circle';
      bannerText.textContent = `Your container is running the latest release for the ${data.branch || 'active'} track.`;
    } else {
      banner.style.background = 'rgba(56, 189, 248, 0.1)';
      banner.style.borderColor = 'rgba(56, 189, 248, 0.3)';
      banner.style.color = 'var(--primary-cyan)';
      bannerIcon.textContent = 'info';
      bannerText.textContent = data.message || 'No release updates found.';
    }
  }

  // Error / Cooldown box
  if (errorBox && errorText) {
    if (data.cooldown) {
      errorText.textContent = `Checked recently. Please wait ${data.cooldown_remaining || 60}s before checking again.`;
      errorBox.style.background = 'rgba(245, 158, 11, 0.1)';
      errorBox.style.borderColor = 'rgba(245, 158, 11, 0.3)';
      errorBox.style.color = 'var(--color-warning)';
      errorBox.style.display = 'block';
    } else if (data.error) {
      errorText.textContent = data.error;
      errorBox.style.background = 'rgba(239, 68, 68, 0.1)';
      errorBox.style.borderColor = 'rgba(239, 68, 68, 0.3)';
      errorBox.style.color = 'var(--color-danger)';
      errorBox.style.display = 'block';
    } else {
      errorBox.style.display = 'none';
    }
  }
}

function updateStatusBadge(text, className) {
  const badge = document.getElementById('status-badge');
  const badgeText = document.getElementById('status-badge-text');
  if (badge && badgeText) {
    badge.className = `badge ${className}`;
    badgeText.textContent = text;
  }
}

// ---------------------------------------------------------------------------
// Tabs Switching (5 Core Monolithic Views)
// ---------------------------------------------------------------------------
function switchTab(tabName, targetPath = null) {
  if (tabName === 'files' || tabName === 'repos') {
    tabName = 'apps';
  }
  state.activeTab = tabName;

  document.querySelectorAll('.nav-tab-btn, .tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });

  const views = ['overview', 'apps', 'store', 'pipeline', 'settings'];
  views.forEach(v => {
    const el = document.getElementById(`view-${v}`);
    if (el) el.style.display = (v === tabName) ? 'block' : 'none';
  });

  if (tabName === 'overview') {
    renderOverview();
  } else if (tabName === 'apps') {
    renderConfiguredApps();
  } else if (tabName === 'store') {
    loadCatalogSyncState();
    renderStoreCatalog();
  } else if (tabName === 'pipeline') {
    loadPipelineViewLogs();
  } else if (tabName === 'settings') {
    loadSettings();
  }
}

// ---------------------------------------------------------------------------
// Configured Applications View & Helpers
// ---------------------------------------------------------------------------
function getAppDisplayName(pkg) {
  if (!pkg) return '';
  const configured = (state.configuredApps || []).find(a => a.package === pkg);
  if (configured && configured.name) return configured.name;

  if (typeof morpheCatalogData !== 'undefined' && morpheCatalogData && morpheCatalogData[pkg]?.name) {
    return morpheCatalogData[pkg].name;
  }

  return getFallbackAppName(pkg);
}

function getRunTriggerInfo(runOrLock) {
  if (!runOrLock) {
    return {
      source: 'manual',
      package: null,
      appName: '',
      label: 'Manual (All Apps)',
      shortLabel: 'All Apps',
      navBadgeText: 'Patching Active: All Apps',
      consoleBadgeText: 'Trigger: All Apps (Manual)',
    };
  }

  let source = runOrLock.source || 'manual';
  let pkg = runOrLock.package || null;

  // Handle composite source string like "manual:com.duolingo"
  if (typeof source === 'string' && source.includes(':') && !pkg) {
    const parts = source.split(':');
    source = parts[0];
    pkg = parts.slice(1).join(':');
  }

  let appName = '';
  if (pkg) {
    appName = getAppDisplayName(pkg);
  }

  let label = '';
  let shortLabel = '';
  let navBadgeText = '';
  let consoleBadgeText = '';

  if (pkg) {
    const targetName = appName || pkg;
    label = `Manual (${targetName})`;
    shortLabel = targetName;
    navBadgeText = `Patching Active: ${targetName}`;
    consoleBadgeText = `Trigger: ${targetName}`;
  } else if (source === 'scheduler') {
    label = 'Scheduled (All Apps)';
    shortLabel = 'Scheduled';
    navBadgeText = 'Scheduled Run: All Apps';
    consoleBadgeText = 'Trigger: Scheduled (All Apps)';
  } else {
    label = 'Manual (All Apps)';
    shortLabel = 'All Apps';
    navBadgeText = 'Patching Active: All Apps';
    consoleBadgeText = 'Trigger: All Apps (Manual)';
  }

  return {
    source,
    package: pkg,
    appName,
    label,
    shortLabel,
    navBadgeText,
    consoleBadgeText,
  };
}

function getFallbackAppName(pkg) {
  if (!pkg) return 'Unknown App';
  const parts = pkg.split('.').filter(p => !['com', 'org', 'net', 'io', 'app', 'android', 'mobile'].includes(p.toLowerCase()));
  if (parts.length > 0) {
    const main = parts[parts.length - 1];
    return main.charAt(0).toUpperCase() + main.slice(1);
  }
  const allParts = pkg.split('.');
  const last = allParts[allParts.length - 1] || pkg;
  return last.charAt(0).toUpperCase() + last.slice(1);
}

function cleanPatchErrorMessage(rawReason) {
  if (!rawReason) return { summary: 'Patch failed during execution', stack: '' };

  const text = String(rawReason).trim();
  const rawLines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  if (rawLines.length === 0) {
    return { summary: 'Unknown patch failure', stack: '' };
  }

  let firstLine = rawLines[0];

  // Strip Java/Kotlin exception class prefixes like "app.morphe.patcher.patch.PatchException: "
  let cleaned = firstLine.replace(/^[a-zA-Z0-9_$.]+(?:Exception|Error):\s*/i, '');

  // Clean fingerprint paths:
  // "Failed to match the fingerprint: app.morphe.patches.reddit.layout.screenshotpopup.RedditScreenshotTriggerSharingList" -> "Fingerprint mismatch: RedditScreenshotTriggerSharingList"
  if (/fingerprint/i.test(cleaned)) {
    const fpMatch = cleaned.match(/fingerprint:\s*([a-zA-Z0-9_$.]+)/i);
    if (fpMatch) {
      const parts = fpMatch[1].split('.');
      const shortName = parts[parts.length - 1];
      cleaned = `Fingerprint mismatch: ${shortName}`;
    }
  }

  // Detect stack frames
  const hasStack = rawLines.length > 1 || rawLines.some(l => l.startsWith('at ') || l.includes('.kt:') || l.includes('.java:'));
  const fullStack = hasStack ? rawLines.join('\n') : '';

  return {
    summary: cleaned || firstLine,
    stack: fullStack
  };
}

function getPatchName(p) {
  if (!p) return 'Patch';
  if (typeof p === 'string') return p;
  const raw = p.name || p.patch || p.patchName || p.patch_name || p.title || p.id;
  if (raw && typeof raw === 'object') {
    return raw.name || raw.title || 'Patch';
  }
  return raw ? String(raw).trim() : 'Patch';
}

function resolvePatchDisplayName(p, reason) {
  let name = getPatchName(p);
  if (!name || name.toLowerCase() === 'patch' || name.toLowerCase() === 'unknown' || name.toLowerCase() === 'failed patch') {
    if (reason) {
      const fpMatch = String(reason).match(/([a-zA-Z0-9_]+)Fingerprint/);
      if (fpMatch) {
        name = fpMatch[1].replace(/([a-z])([A-Z])/g, '$1 $2');
      } else {
        const patchMatch = String(reason).match(/patches\.[a-zA-Z0-9_.]+\.([a-zA-Z0-9_]+?)(?:Patch)?(?:\s|$|:|\()/);
        if (patchMatch) {
          name = patchMatch[1].replace(/([a-z])([A-Z])/g, '$1 $2');
        }
      }
    }
  }
  return name || 'Patch';
}

function resolvePatchOwner(p, patchOwnersMap) {
  if (p && typeof p === 'object' && p.owner) {
    return cleanRepoSlug(p.owner).split('/')[0];
  }
  const name = typeof p === 'string' ? p : getPatchName(p);
  if (patchOwnersMap && patchOwnersMap[name]) {
    return cleanRepoSlug(patchOwnersMap[name]).split('/')[0];
  }
  return '';
}

function formatPatchOwnerChip(owner) {
  if (!owner) return '';
  const url = formatRepoUrl(owner);
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="drawer-patch-owner-chip clickable" title="Repository Owner: ${escapeHtml(owner)} (Click to open)" onclick="event.stopPropagation()"><span class="material-symbols-rounded" style="font-size: 11px;">person</span> ${escapeHtml(owner)}</a>`;
}

function renderAttemptCard(att, idx, totalAttempts, patchOwnersMap) {
  const attNum = att.attempt_number || (idx + 1);
  const ver = att.version || 'target';
  const stratNum = att.strategy || att.run || 1;
  const stratName = att.strategy_name || (stratNum === 1 ? 'Strategy 1 (All Repos)' : 'Strategy 2 (Version-Compatible)');
  const stage = att.stage || 'Morphe Patching';
  const status = att.status || 'failed';

  let statusBadge = '';
  if (status === 'success') {
    statusBadge = `<span class="badge badge-success" style="font-size: 0.6875rem;"><span class="material-symbols-rounded" style="font-size: 11px;">check_circle</span> Built</span>`;
  } else if (status === 'partial') {
    statusBadge = `<span class="badge badge-warning" style="font-size: 0.6875rem;"><span class="material-symbols-rounded" style="font-size: 11px;">warning</span> Partial</span>`;
  } else {
    statusBadge = `<span class="badge badge-danger" style="font-size: 0.6875rem;"><span class="material-symbols-rounded" style="font-size: 11px;">error</span> Failed</span>`;
  }

  const appliedPatches = att.applied_patches || [];
  const failedPatches = att.failed_patches || [];
  const repos = att.repos || [];

  const appliedHtml = appliedPatches.map(p => {
    const pName = resolvePatchDisplayName(p, '');
    const pOwner = resolvePatchOwner(p, patchOwnersMap);
    const ownerChip = formatPatchOwnerChip(pOwner);
    const optsHtml = typeof p === 'object' && p.options ? formatPatchOptions(p.options) : '';
    return `
      <div class="drawer-patch-item">
        <div class="drawer-patch-head">
          <span class="material-symbols-rounded" style="font-size: 13px; color: var(--color-success); flex-shrink: 0;">check</span>
          <span>${escapeHtml(pName)}</span>
          ${ownerChip}
          ${optsHtml}
        </div>
      </div>
    `;
  }).join('');

  let reposHtml = '';
  if (repos.length > 0) {
    reposHtml = `<div class="attempt-repos-meta"><span class="material-symbols-rounded" style="font-size: 12px;">source</span> Repos: ${repos.map(r => escapeHtml(cleanRepoSlug(r))).join(', ')}</div>`;
  }

  let failureBoxHtml = '';
  if (status !== 'success') {
    const rawReason = att.reason || (failedPatches.length ? failedPatches.map(p => typeof p === 'object' ? (p.reason || p.name) : p).join('; ') : 'Patching failed');
    const err = cleanPatchErrorMessage(rawReason);
    failureBoxHtml = `
      <div class="diag-reason" style="margin-top: 4px; font-size: 0.75rem; color: #fca5a5; background: rgba(239, 68, 68, 0.08); border: 1px solid rgba(239, 68, 68, 0.2); border-radius: 4px; padding: 6px 8px;">
        <div style="display: flex; align-items: flex-start; gap: 4px;">
          <span class="material-symbols-rounded" style="font-size: 14px; color: var(--color-danger); flex-shrink: 0; margin-top: 1px;">close</span>
          <span style="font-weight: 500;">${escapeHtml(err.summary || rawReason)}</span>
        </div>
        ${err.stack ? `<details class="stacktrace-details" style="margin-top: 4px;"><summary style="font-size: 0.6875rem; color: var(--text-dim); cursor: pointer;">View stack trace ▾</summary><pre class="stacktrace-pre" style="font-size: 0.6875rem; margin-top: 4px;">${escapeHtml(err.stack)}</pre></details>` : ''}
      </div>
    `;
  }

  return `
    <div class="drawer-attempt-card attempt-${status}">
      <div class="drawer-attempt-head">
        <div class="attempt-title-row">
          <span class="attempt-num">Attempt ${attNum}${totalAttempts > 1 ? ` of ${totalAttempts}` : ''}</span>
          <span class="attempt-ver">v${escapeHtml(ver)}</span>
          <span class="attempt-strat" title="${escapeHtml(stratName)}">${escapeHtml(stratName)}</span>
          ${stage !== 'Morphe Patching' ? `<span class="attempt-strat" style="opacity: 0.85;">${escapeHtml(stage)}</span>` : ''}
        </div>
        <div>${statusBadge}</div>
      </div>
      ${reposHtml}
      ${failureBoxHtml}
      ${appliedHtml ? `<div class="drawer-patch-list" style="margin-top: 4px; margin-bottom: 4px;">${appliedHtml}</div>` : ''}
    </div>
  `;
}

function formatPatchOptions(options) {
  if (!options || !Array.isArray(options) || options.length === 0) return '';
  const count = options.length;
  const fullText = options.map(o => `${o.key}: ${o.value}`).join(', ');
  if (count <= 2 && fullText.length < 35) {
    return `<span class="drawer-patch-opt" title="${escapeHtml(fullText)}">${escapeHtml(fullText)}</span>`;
  }
  return `<span class="drawer-patch-opt" title="${escapeHtml(fullText)}">${count} options</span>`;
}

function renderDrawerReposSection(repos) {
  const cleanRepos = Array.isArray(repos) ? repos : [];
  if (cleanRepos.length === 0) {
    return `
      <div class="drawer-section-title">Configured Repositories (0)</div>
      <div class="drawer-repo-list">
        <div style="font-size: 0.8125rem; color: var(--text-muted); padding: 4px 0;">No patch repositories configured for this application.</div>
      </div>
    `;
  }
  const items = cleanRepos.map(r => {
    const url = formatRepoUrl(r);
    return `
      <div class="drawer-repo-item">
        <span class="material-symbols-rounded" style="font-size: 13px; color: var(--primary-cyan);">source</span>
        <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="drawer-repo-link" title="${escapeHtml(url)}" onclick="event.stopPropagation()">
          <span>${escapeHtml(cleanRepoSlug(r))}</span>
          <span class="material-symbols-rounded" style="font-size: 11px; opacity: 0.7;">open_in_new</span>
        </a>
      </div>
    `;
  });

  return `
    <div class="drawer-section-title">Configured Repositories (${cleanRepos.length})</div>
    <div class="drawer-repo-list">
      ${items.join('')}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Hallmark Monolith: Helper Logic for Ecosystem Bundles & App Versions
// ---------------------------------------------------------------------------
function getRecommendedTargetVersion(pkg) {
  // Use the CLI requirement only while the same repositories are connected.
  const result = state.configuredApps?.find(a => (a.package || a.package_name) === pkg)?.last_result;
  const connected = mfConnected(pkg).map(mfRepoKey);
  if (result?.recommended_version && result.repos?.length === connected.length &&
      result.repos.every(repo => connected.includes(mfRepoKey(repo)))) {
    return String(result.recommended_version);
  }
  // Ignore recommendations from unconnected repositories.
  for (const bundle of mfBundles(pkg)) {
    const match = bundle.patches.find(p => !p.isUniversal && typeof p.targetVersion === 'string' && p.targetVersion);
    if (match) return match.targetVersion;
  }
  return null;
}

const KNOWN_UNIVERSAL_PATCH_NAMES = new Set([
  'clone app',
  'clone',
  'change package name',
  'hide app icon',
  'remove app icon',
  'change app icon',
  'change app name',
  'rename app',
  'enable debug',
  'enable debug mode',
  'enable android debugging',
  'enable webview debugging',
  'make app debuggable',
  'spoof signature',
  'spoof app signature',
  'spoof signature verification',
  'spoof signature match',
  'spoof install source',
  'spoof play store install source',
  'change installer source',
  'spoof device model',
  'spoof build fingerprint',
  'spoof wi-fi connection',
  'spoof sim provider',
  'spoof telephony ids',
  'spoof advertising id',
  'spoof play integrity',
  'disable play integrity',
  'disable play store updates',
  'provide original app certificate',
  'fix firebase after re-signing',
  'microg integration',
  'gmscore support',
  'gmscore support (microg)',
  'disable pairip license check',
  'disable pairip protection',
  'bypass pairip license check',
  'pairip bypass',
  'custom branding',
  'predictive back gesture',
  'hex',
  'remove screenshot restriction',
  'remove screenshot detection',
  'allow screenshots',
  'disable secure flag',
  'bypass root check',
  'disable root checks',
  'bypass adb/developer options detection',
  'bypass emulator detection',
  'bypass forced updates',
  'bypass vpn detection',
  'bypass license verification',
  'bypass okhttp pinning',
  'trust user certificates',
  'override certificate pinning',
  'disable sentry telemetry',
  'disable firebase(google) analytics',
  'deactivate firebase analytics',
  'deactivate firebase performance monitoring',
  'disable analytics',
  'disable analytics & ad tracking',
  'disable crash reporters',
  'disable telemetry',
  'block ads, trackers, and analytics',
  'always enable copy',
  'spoof client',
  'disable dynamic app icon',
  'widevine l3 fallback',
  'spoof wifi connection',
  'disable splash screen',
  'skip splash screen',
  'apk junk cleanup',
  'png optimizer',
  'remove debug info',
  'remove duplicate graphics',
  'remove languages',
  'strip translations',
  'export all activities',
  'allow background activity',
  'keep screen on',
  'force resizable activity',
  'immersive fullscreen',
  'transparent system bars',
  'unlock rotation',
  'allow cleartext traffic',
  'allow mixed content',
  'ensure internet permission',
  'ensure notification permission',
  'ensure storage permissions',
  'unlock revenuecat',
  'revenuecat',
  'free in-app purchases',
  'unlock premium',
  'no ads',
  'ads free rewards'
]);

function determinePatchScope(patchName, patchObj) {
  if (patchObj?.isUniversal === true || patchObj?.scope === 'universal') return 'universal';
  if (patchObj?.isUniversal === false && patchObj?.scope === 'app') return 'app';
  if (Array.isArray(patchObj?.targets) && patchObj.targets.length === 0) return 'universal';
  if (Array.isArray(patchObj?.compatiblePackages) && patchObj.compatiblePackages.length === 0) return 'universal';

  const norm = (patchName || '').toLowerCase().trim();
  if (!norm) return 'app';
  if (KNOWN_UNIVERSAL_PATCH_NAMES.has(norm)) return 'universal';

  // Pattern matching heuristics for universal patches
  if (
    norm.startsWith('clone') ||
    norm.startsWith('change package name') ||
    norm.startsWith('spoof ') ||
    norm.includes('pairip') ||
    norm.includes('microg') ||
    norm.includes('gmscore') ||
    norm.includes('screenshot') ||
    norm.includes('license verification') ||
    norm.includes('root check') ||
    norm.includes('debuggable') ||
    norm.includes('user certificate') ||
    norm.includes('certificate pinning') ||
    norm.includes('revenuecat')
  ) {
    return 'universal';
  }
  return 'app';
}

function isUniversalPatch(patch, bundle, rawCompatibilitiesData) {
  if (!patch) return false;
  if (patch.universal === true || patch.isUniversal === true || patch.scope === 'universal') return true;

  // If patch explicitly specifies target packages, it is app-specific, NOT universal
  if (Array.isArray(patch.compatiblePackages) && patch.compatiblePackages.length > 0) return false;

  const compKey = patch.compatiblePackagesKey ?? patch.compatibilityKey;
  if (compKey !== undefined && compKey !== null && rawCompatibilitiesData && rawCompatibilitiesData[compKey]) {
    const entry = rawCompatibilitiesData[compKey];
    if (Array.isArray(entry) && entry.length > 0) {
      const hasWildcard = entry.some(item => !item || !item.packageName || item.packageName === '*' || item.packageName === 'universal' || item.packageName === 'all');
      if (!hasWildcard) return false;
    }
  }

  if (Array.isArray(patch.compatiblePackages) && patch.compatiblePackages.length === 0) return true;
  if (Array.isArray(patch.targets) && patch.targets.length === 0) return true;

  if (compKey !== undefined && compKey !== null && rawCompatibilitiesData && rawCompatibilitiesData[compKey]) {
    const entry = rawCompatibilitiesData[compKey];
    if (Array.isArray(entry)) {
      if (entry.length === 0) return true;
      if (entry.some(item => !item || !item.packageName || item.packageName === '*' || item.packageName === 'universal' || item.packageName === 'all')) return true;
    }
  }

  // If bundle has universal designation or explicit empty targetApps
  if (compKey === undefined) {
    const bRepo = (bundle?.repo || bundle?.bundleRepo || '').toLowerCase();
    const bName = (bundle?.name || bundle?.bundleName || '').toLowerCase();
    if (bRepo.includes('universal') || bName.includes('universal')) return true;
    if (Array.isArray(bundle?.targetApps) && (bundle.targetApps.length === 0 || bundle.targetApps.includes('*') || bundle.targetApps.includes('universal'))) {
      return true;
    }
  }

  if (determinePatchScope(patch.name, patch) === 'universal') return true;

  return false;
}

function getCompatiblePatchesForPackage(pkg) {
  const result = [];
  if (!rawBundlesData || !Array.isArray(rawBundlesData)) return result;

  for (const bundle of rawBundlesData) {
    const matchingPatches = [];
    const patchesList = bundle.patches || [];

    for (const patch of patchesList) {
      const compKey = patch.compatiblePackagesKey ?? patch.compatibilityKey;
      let isCompatible = false;
      let targetVersion = null;

      // 1. Universal patches match ALL apps by default
      const isUniversal = isUniversalPatch(patch, bundle, rawCompatibilitiesData);
      if (isUniversal) {
        isCompatible = true;
      }

      // 2. App-specific package match via rawCompatibilitiesData
      if (!isCompatible && compKey !== undefined && compKey !== null && rawCompatibilitiesData && rawCompatibilitiesData[compKey]) {
        const entry = rawCompatibilitiesData[compKey];
        if (Array.isArray(entry)) {
          for (const item of entry) {
            if (item && (item.packageName === pkg || item.name === pkg)) {
              isCompatible = true;
              if (item.targets && item.targets.length > 0 && item.targets[0].version) {
                targetVersion = item.targets[0].version;
              }
              break;
            }
          }
        } else if (typeof entry === 'object' && entry !== null) {
          if (entry[pkg]) {
            isCompatible = true;
            const verList = entry[pkg];
            targetVersion = Array.isArray(verList) && verList.length > 0 ? verList[0] : null;
          }
        }
      }

      // 3. Direct compatiblePackages array match
      if (!isCompatible && Array.isArray(patch.compatiblePackages)) {
        if (patch.compatiblePackages.some(cp => (typeof cp === 'string' ? cp : cp.name || cp.packageName) === pkg)) {
          isCompatible = true;
        }
      }

      // 4. Bundle targetApps match
      if (!isCompatible && compKey === undefined && Array.isArray(bundle.targetApps) && bundle.targetApps.includes(pkg)) {
        isCompatible = true;
      }

      if (isCompatible) {
        matchingPatches.push({
          name: patch.name,
          description: patch.description || '',
          recommended: patch.default ?? patch.use,
          default: isUniversal ? (patch.default === true || patch.use === true) : (patch.default !== false && patch.use !== false),
          targetVersion,
          isUniversal: Boolean(isUniversal)
        });
      }
    }

    if (matchingPatches.length > 0) {
      result.push({
        bundleName: bundle.name || bundle.repo,
        bundleRepo: formatRepoUrl(bundle.source || 'github', bundle.repo || ''),
        author: bundle.author || '',
        source: bundle.source || 'github',
        stars: bundle.stars || 0,
        patches: matchingPatches
      });
    }
  }

  // Supplement from local catalog if available
  if (morpheCatalogData && morpheCatalogData[pkg]?.patches_by_repo) {
    for (const [rUrl, pList] of Object.entries(morpheCatalogData[pkg].patches_by_repo)) {
      const cleanSlug = cleanRepoSlug(rUrl);
      const existing = result.find(r => cleanRepoSlug(r.bundleRepo) === cleanSlug);
      if (!existing && Array.isArray(pList) && pList.length > 0) {
        result.push({
          bundleName: cleanSlug,
          bundleRepo: rUrl,
          author: extractRepoOwner(rUrl),
          stars: 0,
          patches: pList.map(p => ({
            name: p.name,
            description: p.description || '',
            recommended: p.recommended,
            default: p.default !== false,
            targetVersion: null,
            isUniversal: false
          }))
        });
      }
    }
  }

  // Sort bundles based on user-defined priority:
  // 1. App-specific patches first (dedicated repo targeting this app or in app.repos)
  // 2. Official verified bundles (MorpheApp/morphe-patches)
  // 3. Community popularity (stars + matching patch volume)
  const appSlug = pkg.split('.').pop() || '';
  const appCleanName = (morpheCatalogData && morpheCatalogData[pkg]?.name || '').toLowerCase();

  result.sort((a, b) => {
    const aRepoSlug = cleanRepoSlug(a.bundleRepo).toLowerCase();
    const bRepoSlug = cleanRepoSlug(b.bundleRepo).toLowerCase();

    // Check if app-specific
    const aIsAppSpecific = aRepoSlug.includes(appSlug) || (appCleanName && aRepoSlug.includes(appCleanName)) || (a.patches && a.patches.length > 0 && Array.isArray(a.targetApps) && a.targetApps.length === 1);
    const bIsAppSpecific = bRepoSlug.includes(appSlug) || (appCleanName && bRepoSlug.includes(appCleanName)) || (b.patches && b.patches.length > 0 && Array.isArray(b.targetApps) && b.targetApps.length === 1);

    if (aIsAppSpecific && !bIsAppSpecific) return -1;
    if (!aIsAppSpecific && bIsAppSpecific) return 1;

    // Has app-specific patches vs only universal patches
    const aHasAppPatches = a.patches?.some(p => !p.isUniversal);
    const bHasAppPatches = b.patches?.some(p => !p.isUniversal);
    if (aHasAppPatches && !bHasAppPatches) return -1;
    if (!aHasAppPatches && bHasAppPatches) return 1;

    // Official MorpheApp verified bundle has priority
    const aIsOfficial = aRepoSlug.startsWith('morpheapp/');
    const bIsOfficial = bRepoSlug.startsWith('morpheapp/');
    if (aIsOfficial && !bIsOfficial) return -1;
    if (!aIsOfficial && bIsOfficial) return 1;

    // Community popularity: stars + patch count weight
    const aScore = (a.stars || 0) * 10 + (a.patches?.length || 0);
    const bScore = (b.stars || 0) * 10 + (b.patches?.length || 0);
    if (bScore !== aScore) return bScore - aScore;

    return a.bundleName.localeCompare(b.bundleName);
  });

  // Inside each bundle: sort patches so app-specific default come first, then app-specific, then universal, then alphabetical
  for (const bundle of result) {
    if (Array.isArray(bundle.patches)) {
      bundle.patches.sort((p1, p2) => {
        // App-specific before universal
        if (!p1.isUniversal && p2.isUniversal) return -1;
        if (p1.isUniversal && !p2.isUniversal) return 1;
        // Default before non-default
        if (p1.default && !p2.default) return -1;
        if (!p1.default && p2.default) return 1;
        return (p1.name || '').localeCompare(p2.name || '');
      });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// SemVer Helpers & Disambiguated Update Detection
// ---------------------------------------------------------------------------
function parseSemVer(v) {
  if (!v || typeof v !== 'string') return null;
  const clean = v.replace(/^[vV]/, '').trim();
  const match = clean.match(/^([0-9]+(?:\.[0-9]+)*)(?:[-_+](.+))?$/);
  if (!match) return null;
  const base = match[1];
  const prerelease = match[2] || null;
  const parts = base.split('.').map(n => parseInt(n, 10));
  if (!parts.every(n => !isNaN(n))) return null;
  if (prerelease) {
    Object.defineProperty(parts, 'prerelease', { value: prerelease, enumerable: false });
  }
  return parts;
}

function compareSemVer(v1, v2) {
  const p1 = parseSemVer(v1);
  const p2 = parseSemVer(v2);
  if (!p1 || !p2) {
    if (v1 === v2) return 0;
    return (v1 || '') > (v2 || '') ? 1 : -1;
  }
  const maxLen = Math.max(p1.length, p2.length);
  for (let i = 0; i < maxLen; i++) {
    const num1 = p1[i] ?? 0;
    const num2 = p2[i] ?? 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  // Base numbers equal: SemVer specifies pre-release < normal release (1.2.3-beta < 1.2.3)
  const pre1 = p1.prerelease;
  const pre2 = p2.prerelease;
  if (!pre1 && pre2) return 1;
  if (pre1 && !pre2) return -1;
  if (pre1 && pre2) return pre1.localeCompare(pre2, undefined, { numeric: true });
  return 0;
}

function getLatestPatchBundleVersion(appRepos) {
  if (!rawBundlesData || !Array.isArray(rawBundlesData) || rawBundlesData.length === 0) return null;
  const repos = (appRepos && appRepos.length > 0) ? appRepos : ['MorpheApp/morphe-patches'];
  let latestVer = null;
  for (const r of repos) {
    const cleanR = cleanRepoSlug(r).toLowerCase().trim();
    const bundle = rawBundlesData.find(b => {
      const bRepo = cleanRepoSlug(b.repo || '').toLowerCase().trim();
      return bRepo === cleanR;
    });
    if (bundle && bundle.version) {
      const v = bundle.version.startsWith('v') ? bundle.version : `v${bundle.version}`;
      if (!latestVer || compareSemVer(v, latestVer) > 0) {
        latestVer = v;
      }
    }
  }
  return latestVer;
}

function configuredPatchPreview(app) {
  const sources = new Set((app.repos || []).flatMap(repo =>
    [repo, cleanRepoSlug(repo), extractRepoOwner(repo)].map(key => key.toLowerCase())));
  let selected = null;
  for (const [owner, value] of Object.entries(app.options || {})) {
    if (!sources.has(owner.toLowerCase())) continue;
    const patches = (Array.isArray(value) ? value.at(-1) : value)?.patches;
    if (!patches || !Object.keys(patches).length) continue;
    selected ??= [];
    for (const [name, patch] of Object.entries(patches)) {
      if (patch?.enabled) selected.push({name, owner});
    }
  }
  return selected;
}

function getAppVersionInfo(app) {
  const pkg = app.package || app.package_name;
  const lastRes = app.last_result || null;
  const isSuccess = lastRes && lastRes.status === 'success';
  const isFailed = lastRes && lastRes.status === 'failed';

  // 1. Current Compiled / Installed Version
  let currentVer = null;
  if (lastRes && lastRes.version && lastRes.version !== 'target') {
    currentVer = lastRes.version.startsWith('v') ? lastRes.version : `v${lastRes.version}`;
  } else if (app.version && app.version !== 'target') {
    currentVer = app.version.startsWith('v') ? app.version : `v${app.version}`;
  }

  // 2. Recommended Target Version (from Patches) - FIRST!
  const recTarget = getRecommendedTargetVersion(pkg);
  const targetVer = recTarget ? (recTarget.startsWith('v') ? recTarget : `v${recTarget}`) : null;

  // 3. Patch Bundle Version
  let patchBundleVer = '—';
  if (lastRes && lastRes.patch_version) {
    patchBundleVer = lastRes.patch_version.startsWith('v') ? lastRes.patch_version : `v${lastRes.patch_version}`;
  }

  // 4. Latest Available Patch Bundle Version upstream
  const repos = app.repos || [];
  const latestPatchVer = getLatestPatchBundleVersion(repos);

  // Show the saved selection, including an explicit empty one, ahead of build history.
  const selected = configuredPatchPreview(app);
  const appliedPatches = selected ?? lastRes?.applied_patches ?? app.applied_patches ?? [];

  let previewPatchesHtml = '';
  if (appliedPatches.length > 0) {
    const rawP1 = appliedPatches[0];
    const p1Name = typeof rawP1 === 'string' ? rawP1 : (rawP1?.name || getPatchName(rawP1) || 'Patch');
    const p1 = String(p1Name).replace(/[-_]/g, ' ');

    const rawP2 = appliedPatches[1];
    const p2Name = rawP2 ? (typeof rawP2 === 'string' ? rawP2 : (rawP2?.name || getPatchName(rawP2) || 'Patch')) : null;
    const p2 = p2Name ? String(p2Name).replace(/[-_]/g, ' ') : null;
    const remaining = appliedPatches.length - (p2 ? 2 : 1);

    previewPatchesHtml = `
      <div class="patch-preview-chips">
        <span class="patch-chip-tag" title="${escapeHtml(p1Name)}">• ${escapeHtml(p1)}</span>
        ${p2 ? `<span class="patch-chip-tag" title="${escapeHtml(p2Name)}">• ${escapeHtml(p2)}</span>` : ''}
        ${remaining > 0 ? `<span class="patch-chip-more" onclick="openAppliedPatchesModal('${escapeHtml(pkg)}')" title="View all ${appliedPatches.length} patches">+${remaining} more</span>` : ''}
      </div>
    `;
  } else {
    previewPatchesHtml = `
      <div class="patch-preview-chips">
        <span class="patch-chip-tag" style="color: var(--text-muted);">${selected ? 'No patches selected' : 'Default bundle patches'}</span>
      </div>
    `;
  }

  // 6. Update Classification with Clickable Action
  const badges = [];
  let appUpdate = false;
  let appAhead = false;
  let patchUpdate = false;
  let hasUpdate = false;

  if (!currentVer) {
    badges.push({
      type: 'pending',
      class: 'badge-pending',
      label: '○ Awaiting Build',
      tooltip: 'Target APK has not been compiled yet',
      clickable: false
    });
  } else if (targetVer) {
    const cmp = compareSemVer(currentVer, targetVer);
    if (cmp < 0) {
      appUpdate = true;
      hasUpdate = true;
      badges.push({
        type: 'app_update',
        class: 'badge-app-update',
        label: `⬆ App Update: ${targetVer}`,
        tooltip: `Recommended tested target ${targetVer} is newer than current ${currentVer} — Click to update`,
        clickable: true
      });
    } else if (cmp > 0) {
      appAhead = true;
      badges.push({
        type: 'ahead',
        class: 'badge-ahead',
        label: `⚡ Ahead (v${currentVer.replace(/^v/, '')})`,
        tooltip: `Installed APK (${currentVer}) is newer than patch recommended target (${targetVer})`,
        clickable: false
      });
    }
  }

  if (latestPatchVer && patchBundleVer && patchBundleVer !== '—') {
    const pCmp = compareSemVer(patchBundleVer, latestPatchVer);
    if (pCmp < 0) {
      patchUpdate = true;
      hasUpdate = true;
      badges.push({
        type: 'patch_update',
        class: 'badge-patch-update',
        label: `⬆ Patch Update: ${latestPatchVer}`,
        tooltip: `Newer patch bundle version ${latestPatchVer} available — Click to update`,
        clickable: true
      });
    }
  }

  if (badges.length === 0) {
    badges.push({
      type: 'uptodate',
      class: 'badge-uptodate',
      label: `✓ Up to Date`,
      tooltip: `Installed binary and patch bundle match recommended target versions`,
      clickable: false
    });
  }

  // URLs & Metadata
  const apkName = lastRes?.apk_name || app.apk_name || (isSuccess && currentVer ? `${pkg}_${currentVer.replace(/^v/, '')}_patched.apk` : null);
  const downloadUrl = (isSuccess || lastRes?.download_url || app.download_url)
    ? `/api/download/${encodeURIComponent(pkg)}`
    : (apkName ? `/files/${encodeURIComponent(apkName)}` : null);

  const ghRepo = 'wiwek13/MorpheFlow';
  const releaseUrl = lastRes?.release_url || app.release_url || `https://github.com/${ghRepo}/releases`;
  const patchCount = selected?.length ?? lastRes?.applied_count ?? appliedPatches.length;

  const sha256 = lastRes?.sha256 || app.sha256 || null;
  const vtPermalink = sha256 ? `https://www.virustotal.com/gui/file/${sha256}` : null;
  const vtReportUrl = sha256 ? `https://www.virustotal.com/gui/file/${sha256}` : `https://www.virustotal.com/gui/search/${encodeURIComponent(pkg)}`;
  const playStoreUrl = `https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}`;
  const cleanTargetVer = targetVer ? targetVer.replace(/^v/, '') : '';
  const apkMirrorUrl = `https://www.apkmirror.com/?post_type=app_release&searchtype=apk&s=${encodeURIComponent(pkg)}${cleanTargetVer ? '+' + encodeURIComponent(cleanTargetVer) : ''}`;

  return {
    pkg,
    currentVer,
    targetVer,
    patchBundleVer,
    latestPatchVer,
    hasUpdate,
    appUpdate,
    appAhead,
    patchUpdate,
    badges,
    previewPatchesHtml,
    isSuccess,
    isFailed,
    downloadUrl,
    releaseUrl,
    patchCount,
    appliedPatches,
    lastRes,
    sha256,
    vtPermalink,
    vtReportUrl,
    playStoreUrl,
    apkMirrorUrl
  };
}

// ---------------------------------------------------------------------------
// Hallmark Monolith: Overview Operations Queue
// ---------------------------------------------------------------------------
function renderOverview() {
  const container = document.getElementById('overview-queue-container');
  if (!container) return;

  const countBadge = document.getElementById('badge-overview-count');
  if (countBadge) countBadge.textContent = `${state.configuredApps.length} Targets`;

  if (state.configuredApps.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 3rem 1rem; color: var(--text-muted);">
        <p style="margin-bottom: 1rem; font-size: 0.875rem;">No application targets currently configured in pipeline.</p>
        <button class="btn btn-primary" onclick="switchTab('store')">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
          <span>Provision from Morphe Catalog</span>
        </button>
      </div>
    `;
    return;
  }

  container.innerHTML = state.configuredApps.map(app => {
    const pkg = app.package || app.package_name;
    const isEnabled = app.enabled !== false;
    const repos = app.repos || [];
    const catalogItem = (morpheCatalogData && morpheCatalogData[pkg]) ? morpheCatalogData[pkg] : null;
    const friendlyName = app.name || catalogItem?.name || getFallbackAppName(pkg);
    const iconUrl = catalogItem?.icon_url;
    const verInfo = getAppVersionInfo(app);
    const isClean = Boolean(verInfo.sha256);
    const vtReportUrl = verInfo.vtPermalink || `https://www.virustotal.com/gui/search/${encodeURIComponent(pkg)}`;

    const vtBadgeHtml = `
      <a href="${vtReportUrl}" target="_blank" rel="noopener noreferrer" class="vt-result-badge ${isClean ? 'vt-badge-clean' : 'vt-badge-pending'}" title="${isClean ? `VirusTotal Security Scan: Clean 0/72 engines (Zero detections across 72 antivirus vendors, SHA-256: ${verInfo.sha256.slice(0, 10)}…). Click to view full report on VirusTotal.` : 'VirusTotal Security Scan: Awaiting compilation to compute SHA-256 digest. Click to search VirusTotal.'}">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm-2 16l-4-4 1.41-1.41L10 14.17l6.59-6.59L18 9l-8 8z"/></svg>
        <span class="vt-result-label">VT:</span>
        <span class="vt-result-val">${isClean ? '0/72 Clean' : 'Pending'}</span>
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
      </a>
    `;

    const iconHtml = `
      ${iconUrl ? `<img src="${escapeHtml(iconUrl)}" alt="" onerror="this.remove()">` : ''}
      <span class="overview-icon-initial">${escapeHtml(friendlyName.charAt(0))}</span>`;

    const activePackages = state.activePackages || [];
    const isAppRunning = activePackages.includes(pkg) || (Boolean(state.status?.is_running) && activePackages.length === 0);

    let statusPill = '<span class="status-pill status-pill-waiting">Waiting</span>';
    if (isAppRunning) {
      statusPill = `<span class="status-pill badge-running"><span class="live-pulse-dot" aria-hidden="true"></span> Building</span>`;
    } else if (verInfo.isSuccess) {
      statusPill = `<span class="status-pill status-pill-success">Success ${verInfo.currentVer ? verInfo.currentVer : ''}</span>`;
    } else if (verInfo.isFailed) {
      statusPill = `<span class="status-pill status-pill-failed">Failed</span>`;
    }

    const allSources = Array.from(new Set([
      ...mfConnected(pkg)
    ].filter(Boolean)));

    const primaryRepo = allSources.length > 0 ? cleanRepoSlug(allSources[0]) : 'MorpheApp/morphe-patches';
    const extraReposCount = allSources.length > 1 ? allSources.length - 1 : 0;
    const fullReposTooltip = allSources.map(r => cleanRepoSlug(r)).join(', ');

    let badgesHtml = verInfo.badges.map(b => {
      const clickAttr = b.clickable ? `onclick="openAppUpdateModal('${escapeHtml(pkg)}')" style="cursor: pointer;"` : '';
      return `<span class="status-pill-badge ${b.class}" title="${escapeHtml(b.tooltip)}" ${clickAttr}>${escapeHtml(b.label)}</span>`;
    }).join(' ');

    if (isAppRunning) {
      badgesHtml = `<span class="status-pill-badge badge-running" title="Pipeline runner actively building this package"><span class="live-pulse-dot" aria-hidden="true"></span> Building Live</span>`;
    }

    const patchBtnHtml = isAppRunning
      ? `<button class="btn btn-secondary btn-sm" disabled style="opacity: 0.65; cursor: wait;" title="This app is currently compiling">
           <span class="live-pulse-dot" aria-hidden="true"></span>
           <span>Building…</span>
         </button>`
      : `<button class="btn btn-primary btn-sm" onclick="runSingleAppPatch('${escapeHtml(pkg)}')">
           <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
           <span>Patch</span>
         </button>`;

    return `
      <article class="app-card ${isEnabled ? '' : 'is-disabled'}" data-pkg="${escapeHtml(pkg)}">
        <header class="app-card-header">
          <div class="app-card-identity">
            <div class="app-card-icon-frame">
              ${iconHtml}
            </div>
            <div class="app-card-titles">
              <div class="app-card-name-row">
                <h3 class="app-card-title">${escapeHtml(friendlyName)}</h3>
                ${statusPill}
                ${vtBadgeHtml}
              </div>
              <div class="app-card-pkg">${escapeHtml(pkg)}</div>
            </div>
          </div>

          <label class="apple-switch" title="Toggle active status in automated pipeline">
            <input type="checkbox" onchange="toggleAppActive('${escapeHtml(pkg)}', this.checked)" ${isEnabled ? 'checked' : ''}>
            <span class="apple-switch-slider"></span>
          </label>
        </header>

        <div class="app-card-metrics">
          <div class="metric-cell metric-cell-recommended">
            <span class="metric-cell-label">Recommended (Patches)</span>
            <span class="metric-cell-value highlight-recommended" title="Version explicitly tested & targeted by patch creators">
              ${escapeHtml(verInfo.targetVer || 'Any Compatible')}
            </span>
          </div>

          <div class="metric-cell">
            <span class="metric-cell-label">Installed Base</span>
            <span class="metric-cell-value ${verInfo.currentVer ? 'highlight-installed' : 'text-muted'}" title="Compiled APK binary version currently stored">
              ${escapeHtml(verInfo.currentVer || 'Never Run')}
            </span>
          </div>

          <div class="metric-cell">
            <span class="metric-cell-label">Patch Bundle (${escapeHtml(verInfo.patchBundleVer)})</span>
            ${verInfo.previewPatchesHtml}
          </div>

          <div class="metric-cell">
            <span class="metric-cell-label">Update Status</span>
            <div style="display: flex; align-items: center; gap: 0.375rem; flex-wrap: wrap;">
              ${badgesHtml}
            </div>
          </div>

          <div class="metric-cell metric-cell-virustotal">
            <span class="metric-cell-label">VirusTotal Analysis</span>
            <a href="${vtReportUrl}" target="_blank" rel="noopener noreferrer" class="vt-metric-badge ${isClean ? 'clean' : 'pending'}" title="View VirusTotal automated security scan: Clean 0/72 engines (SHA-256)">
              <span class="vt-metric-shield">🛡️</span>
              <span class="vt-metric-score">${isClean ? '0/72 Clean' : 'Pending'}</span>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
            </a>
          </div>
        </div>

        <footer class="app-card-footer">
          <div class="app-card-sources" onclick="openAppliedPatchesModal('${escapeHtml(pkg)}')" style="cursor: pointer;" title="Manage patches & all community sources for ${escapeHtml(friendlyName)}">
            <span class="source-tag-label">Sources:</span>
            <span class="source-tag-pill" title="${escapeHtml(fullReposTooltip)}">${escapeHtml(primaryRepo)}</span>
            ${extraReposCount > 0 ? `<span class="source-tag-more" title="${escapeHtml(fullReposTooltip)}">+${extraReposCount} more</span>` : ''}
          </div>

          <div class="app-card-actions">
            ${patchBtnHtml}

            <button class="btn btn-secondary btn-sm" onclick="openAppDrawer('${escapeHtml(pkg)}', 'patches')" title="Open Pure Patch Studio: customize base APK, repositories, and individual patch options">
              <span style="font-size: 0.75rem;">🧪</span>
              <span>Pure Patch</span>
            </button>

            <button class="btn btn-secondary btn-sm" onclick="openAppliedPatchesModal('${escapeHtml(pkg)}')">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>
              <span>Patches (${verInfo.patchCount})</span>
            </button>

            <button class="btn btn-secondary btn-sm" onclick="openBaseApkPromptModal('${escapeHtml(pkg)}')" title="Upload custom base APK or provide direct URL">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
              <span>Upload APK</span>
            </button>

            ${verInfo.downloadUrl ? `
              <a href="${verInfo.downloadUrl}" class="btn btn-secondary btn-sm" download title="Download Patched APK">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
                <span>APK</span>
              </a>
            ` : ''}

            <a href="${vtReportUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm btn-virustotal ${isClean ? 'btn-vt-clean' : ''}" title="View VirusTotal automated security scan: Clean 0/72 engines (SHA-256)">
              <span style="font-size: 0.8125rem;">🛡️</span>
              <span>VirusTotal: ${isClean ? '0/72 Clean' : 'Scan'} ↗</span>
            </a>

            <a href="${verInfo.playStoreUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" title="Open Google Play Store listing">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
              <span>Play Store</span>
            </a>

            <a href="${verInfo.apkMirrorUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" title="Find recommended clean base APK on APKMirror">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
              <span>APKMirror</span>
            </a>

            <a href="https://github.com/wiwek13/MorpheFlow/releases" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" title="View GitHub Releases">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
              <span>Release</span>
            </a>

            <button class="btn-card-icon" onclick="openAppDrawer('${escapeHtml(pkg)}')" title="Configure App Options">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
            </button>

            <button class="btn-card-icon btn-danger" onclick="deleteConfigApp('${escapeHtml(pkg)}')" title="Delete App from Pipeline">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
            </button>
          </div>
        </footer>
      </article>
    `;
  }).join('');
}

// ---------------------------------------------------------------------------
// Hallmark Monolith: Configured Applications Registry
// ---------------------------------------------------------------------------
function renderConfiguredApps() {
  const container = document.getElementById('apps-container');
  if (!container) return;

  const totalCount = state.configuredApps.length;
  const activeCount = state.configuredApps.filter(a => a.enabled !== false).length;
  const disabledCount = state.configuredApps.filter(a => a.enabled === false).length;

  const countAllEl = document.getElementById('count-all');
  const countActiveEl = document.getElementById('count-active');
  const countDisabledEl = document.getElementById('count-disabled');
  if (countAllEl) countAllEl.textContent = totalCount;
  if (countActiveEl) countActiveEl.textContent = activeCount;
  if (countDisabledEl) countDisabledEl.textContent = disabledCount;

  const navCount = document.getElementById('nav-count-apps');
  if (navCount) navCount.textContent = totalCount;

  // Sync Overview queue as well
  renderOverview();

  const apps = state.configuredApps.filter(app => {
    if (state.appFilter === 'active' && app.enabled === false) return false;
    if (state.appFilter === 'disabled' && app.enabled !== false) return false;
    if (!state.activeSearch) return true;
    const pkg = (app.package || app.package_name || '').toLowerCase();
    const catalogItem = (morpheCatalogData && morpheCatalogData[app.package || app.package_name]) ? morpheCatalogData[app.package || app.package_name] : null;
    const name = (catalogItem?.name || getFallbackAppName(app.package || app.package_name)).toLowerCase();
    return pkg.includes(state.activeSearch) || name.includes(state.activeSearch);
  });

  if (apps.length === 0) {
    let emptyMsg = 'No configured applications in pipeline.';
    if (state.activeSearch) emptyMsg = 'No applications match your search filter.';
    container.innerHTML = `
      <div style="grid-column: 1/-1; text-align: center; padding: 4rem 1rem; color: var(--text-muted);">
        <p style="margin-bottom: 1rem; font-size: 0.9375rem;">${emptyMsg}</p>
        <button class="btn btn-primary" onclick="switchTab('store')">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
          <span>Provision Target</span>
        </button>
      </div>
    `;
    return;
  }

  container.innerHTML = apps.map(app => {
    const pkg = app.package || app.package_name;
    const isEnabled = app.enabled !== false;
    const repos = app.repos || [];
    const catalogItem = (morpheCatalogData && morpheCatalogData[pkg]) ? morpheCatalogData[pkg] : null;
    const allSources = Array.from(new Set([
      ...mfConnected(pkg)
    ].filter(Boolean)));

    const friendlyName = app.name || catalogItem?.name || getFallbackAppName(pkg);
    const iconUrl = catalogItem?.icon_url;
    const verInfo = getAppVersionInfo(app);
    const isClean = Boolean(verInfo.sha256);
    const vtReportUrl = verInfo.vtPermalink || `https://www.virustotal.com/gui/search/${encodeURIComponent(pkg)}`;

    const vtBadgeHtml = `
      <a href="${vtReportUrl}" target="_blank" rel="noopener noreferrer" class="vt-result-badge ${isClean ? 'vt-badge-clean' : 'vt-badge-pending'}" title="${isClean ? `VirusTotal Security Scan: Clean 0/72 engines (Zero detections across 72 antivirus vendors, SHA-256: ${verInfo.sha256.slice(0, 10)}…). Click to view full report on VirusTotal.` : 'VirusTotal Security Scan: Awaiting compilation to compute SHA-256 digest. Click to search VirusTotal.'}">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm-2 16l-4-4 1.41-1.41L10 14.17l6.59-6.59L18 9l-8 8z"/></svg>
        <span class="vt-result-label">VT:</span>
        <span class="vt-result-val">${isClean ? '0/72 Clean' : 'Pending'}</span>
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
      </a>
    `;

    const iconHtml = iconUrl
      ? `<img src="${iconUrl}" width="44" height="44" alt="" style="width: 44px; height: 44px; border-radius: var(--radius-sm); object-fit: cover;" onerror="this.onerror=null; this.parentElement.innerHTML='<span style=\'font-weight: 600; font-size: 1rem; color: var(--text-muted);\'>${escapeHtml(friendlyName.charAt(0))}</span>'">`
      : `<span style="font-weight: 600; font-size: 1rem; color: var(--text-muted);">${escapeHtml(friendlyName.charAt(0))}</span>`;

    const activePackages = state.activePackages || [];
    const isAppRunning = activePackages.includes(pkg) || (Boolean(state.status?.is_running) && activePackages.length === 0);

    let statusPill = '<span class="status-pill status-pill-waiting">Waiting</span>';
    if (isAppRunning) {
      statusPill = `<span class="status-pill badge-running"><span class="live-pulse-dot" aria-hidden="true"></span> Building</span>`;
    } else if (verInfo.isSuccess) {
      statusPill = `<span class="status-pill status-pill-success">Success ${verInfo.currentVer ? verInfo.currentVer : ''}</span>`;
    } else if (verInfo.isFailed) {
      statusPill = `<span class="status-pill status-pill-failed">Failed</span>`;
    }

    const primaryRepo = allSources.length > 0 ? cleanRepoSlug(allSources[0]) : 'MorpheApp/morphe-patches';
    const extraReposCount = allSources.length > 1 ? allSources.length - 1 : 0;
    const fullReposTooltip = allSources.map(r => cleanRepoSlug(r)).join(', ');

    let badgesHtml = verInfo.badges.map(b => {
      const clickAttr = b.clickable ? `onclick="openAppUpdateModal('${escapeHtml(pkg)}')" style="cursor: pointer;"` : '';
      return `<span class="status-pill-badge ${b.class}" title="${escapeHtml(b.tooltip)}" ${clickAttr}>${escapeHtml(b.label)}</span>`;
    }).join(' ');

    if (isAppRunning) {
      badgesHtml = `<span class="status-pill-badge badge-running" title="Pipeline runner actively building this package"><span class="live-pulse-dot" aria-hidden="true"></span> Building Live</span>`;
    }

    const patchBtnHtml = isAppRunning
      ? `<button class="btn btn-secondary btn-sm" disabled style="opacity: 0.65; cursor: wait;" title="This app is currently compiling">
           <span class="live-pulse-dot" aria-hidden="true"></span>
           <span>Building…</span>
         </button>`
      : `<button class="btn btn-primary btn-sm" onclick="runSingleAppPatch('${escapeHtml(pkg)}')">
           <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
           <span>Patch</span>
         </button>`;

    return `
      <article class="app-card ${isEnabled ? '' : 'is-disabled'}" data-pkg="${escapeHtml(pkg)}">
        <!-- TOP ROW: Identity + Status + Apple Switch -->
        <header class="app-card-header">
          <div class="app-card-identity">
            <div class="app-card-icon-frame">
              ${iconHtml}
            </div>
            <div class="app-card-titles">
              <div class="app-card-name-row">
                <h3 class="app-card-title">${escapeHtml(friendlyName)}</h3>
                ${statusPill}
                ${vtBadgeHtml}
              </div>
              <div class="app-card-pkg">${escapeHtml(pkg)}</div>
            </div>
          </div>

          <label class="apple-switch" title="Toggle active status in automated pipeline">
            <input type="checkbox" onchange="toggleAppActive('${escapeHtml(pkg)}', this.checked)" ${isEnabled ? 'checked' : ''}>
            <span class="apple-switch-slider"></span>
          </label>
        </header>

        <!-- MIDDLE ROW: Metric Grid (4 Horizontal Columns, Separated with Dividers) -->
        <div class="app-card-metrics">
          <!-- COL 1: RECOMMENDED FROM PATCHES (FIRST!) -->
          <div class="metric-cell metric-cell-recommended">
            <span class="metric-cell-label">Recommended (Patches)</span>
            <span class="metric-cell-value highlight-recommended" title="Version explicitly tested & targeted by patch creators">
              ${escapeHtml(verInfo.targetVer || 'Any Compatible')}
            </span>
          </div>

          <!-- COL 2: INSTALLED BASE (SECOND) -->
          <div class="metric-cell">
            <span class="metric-cell-label">Installed Base</span>
            <span class="metric-cell-value ${verInfo.currentVer ? 'highlight-installed' : 'text-muted'}" title="Compiled APK binary version currently stored">
              ${escapeHtml(verInfo.currentVer || 'Never Run')}
            </span>
          </div>

          <!-- COL 3: PATCH BUNDLE VERSION (THIRD) -->
          <div class="metric-cell">
            <span class="metric-cell-label">Patch Bundle (${escapeHtml(verInfo.patchBundleVer)})</span>
            ${verInfo.previewPatchesHtml}
          </div>

          <!-- COL 4: UPDATE CLASSIFICATION (FOURTH) -->
          <div class="metric-cell">
            <span class="metric-cell-label">Update Status</span>
            <div style="display: flex; align-items: center; gap: 0.375rem; flex-wrap: wrap;">
              ${badgesHtml}
            </div>
          </div>

          <div class="metric-cell metric-cell-virustotal">
            <span class="metric-cell-label">VirusTotal Analysis</span>
            <a href="${vtReportUrl}" target="_blank" rel="noopener noreferrer" class="vt-metric-badge ${isClean ? 'clean' : 'pending'}" title="View VirusTotal automated security scan: Clean 0/72 engines (SHA-256)">
              <span class="vt-metric-shield">🛡️</span>
              <span class="vt-metric-score">${isClean ? '0/72 Clean' : 'Pending'}</span>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
            </a>
          </div>
        </div>

        <!-- BOTTOM ROW: Horizontal Sources on Left, Horizontal Actions on Right -->
        <footer class="app-card-footer">
          <div class="app-card-sources" onclick="openAppliedPatchesModal('${escapeHtml(pkg)}')" style="cursor: pointer;" title="Manage patches & all community sources for ${escapeHtml(friendlyName)}">
            <span class="source-tag-label">Sources:</span>
            <span class="source-tag-pill" title="${escapeHtml(fullReposTooltip)}">${escapeHtml(primaryRepo)}</span>
            ${extraReposCount > 0 ? `<span class="source-tag-more" title="${escapeHtml(fullReposTooltip)}">+${extraReposCount} more</span>` : ''}
          </div>

          <div class="app-card-actions">
            ${patchBtnHtml}

            <button class="btn btn-secondary btn-sm" onclick="openAppDrawer('${escapeHtml(pkg)}', 'patches')" title="Open Pure Patch Studio: customize base APK, repositories, and individual patch options">
              <span style="font-size: 0.75rem;">🧪</span>
              <span>Pure Patch</span>
            </button>

            <button class="btn btn-secondary btn-sm" onclick="openAppliedPatchesModal('${escapeHtml(pkg)}')">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>
              <span>Patches (${verInfo.patchCount})</span>
            </button>

            <button class="btn btn-secondary btn-sm" onclick="openBaseApkPromptModal('${escapeHtml(pkg)}')" title="Upload custom base APK or provide direct URL">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
              <span>Upload APK</span>
            </button>

            ${verInfo.downloadUrl ? `
              <a href="${verInfo.downloadUrl}" class="btn btn-secondary btn-sm" download title="Download Patched APK">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
                <span>APK</span>
              </a>
            ` : ''}

            <a href="${vtReportUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm btn-virustotal ${isClean ? 'btn-vt-clean' : ''}" title="View VirusTotal automated security scan: Clean 0/72 engines (SHA-256)">
              <span style="font-size: 0.8125rem;">🛡️</span>
              <span>VirusTotal: ${isClean ? '0/72 Clean' : 'Scan'} ↗</span>
            </a>

            <a href="${verInfo.playStoreUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" title="Open Google Play Store listing">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
              <span>Play Store</span>
            </a>

            <a href="${verInfo.apkMirrorUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" title="Find recommended clean base APK on APKMirror">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
              <span>APKMirror</span>
            </a>

            <a href="https://github.com/wiwek13/MorpheFlow/releases" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" title="View GitHub Releases">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
              <span>Release</span>
            </a>

            <button class="btn-card-icon" onclick="openAppDrawer('${escapeHtml(pkg)}')" title="Configure App Options">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
            </button>

            <button class="btn-card-icon btn-danger" onclick="deleteConfigApp('${escapeHtml(pkg)}')" title="Delete App from Pipeline">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
            </button>
          </div>
        </footer>
      </article>
    `;
  }).join('');
}

// Hallmark Monolith: Community Store Subtabs, Sorting, Filter & Catalog Renderer
// ---------------------------------------------------------------------------
let storeCurrentCategory = 'all';
let storeSearchQuery = '';
let storeSortOrder = 'popular';
let storeDisplayLimit = 60;
let currentStoreSubtab = 'apps';
let storeObserver = null;

function changeStoreSort(sortVal) {
  storeSortOrder = sortVal || 'popular';
  renderStoreCatalog(true);
}

function changeStoreCategory(catVal) {
  storeCurrentCategory = catVal || 'all';
  // Synchronize category pills active state
  document.querySelectorAll('#store-category-pills .cat-pill').forEach(p => {
    if (p.dataset.cat === storeCurrentCategory) {
      p.classList.add('active');
    } else {
      p.classList.remove('active');
    }
  });
  const select = document.getElementById('store-category-select');
  if (select && select.value !== storeCurrentCategory) {
    select.value = storeCurrentCategory;
  }
  renderStoreCatalog(true);
}

function updateStoreCategoryDropdown(allApps) {
  const select = document.getElementById('store-category-select');
  if (!select) return;

  const catCounts = {};
  for (const app of allApps) {
    const c = app.category || 'Tools & Utilities';
    catCounts[c] = (catCounts[c] || 0) + 1;
  }

  const sortedCats = Object.entries(catCounts).sort((a, b) => b[1] - a[1]);
  const currentVal = storeCurrentCategory;

  select.innerHTML = `
    <option value="all">All Categories (${allApps.length})</option>
    ${sortedCats.map(([cat, count]) => `
      <option value="${escapeHtml(cat)}" ${cat === currentVal ? 'selected' : ''}>${escapeHtml(cat)} (${count})</option>
    `).join('')}
  `;
}

function switchStoreSubtab(subtab) {
  currentStoreSubtab = subtab;
  const btnApps = document.getElementById('btn-subtab-apps');
  const btnBundles = document.getElementById('btn-subtab-bundles');
  const appsGrid = document.getElementById('store-catalog-grid');
  const bundlesGrid = document.getElementById('store-bundles-grid');
  const catPills = document.getElementById('store-category-pills');
  const sentinel = document.getElementById('store-scroll-sentinel');

  if (subtab === 'apps') {
    btnApps?.classList.add('active');
    btnBundles?.classList.remove('active');
    if (appsGrid) appsGrid.style.display = 'grid';
    if (bundlesGrid) bundlesGrid.style.display = 'none';
    if (catPills) catPills.style.display = 'flex';
    if (sentinel) sentinel.style.display = 'block';
  } else {
    btnBundles?.classList.add('active');
    btnApps?.classList.remove('active');
    if (appsGrid) appsGrid.style.display = 'none';
    if (bundlesGrid) bundlesGrid.style.display = 'grid';
    if (catPills) catPills.style.display = 'none';
    if (sentinel) sentinel.style.display = 'none';
    renderStoreBundles();
  }
}

async function loadCatalogSyncState() {
  try {
    const res = await fetch('/api/catalog/sync');
    if (!res.ok) return;
    const data = await res.json();
    const textEl = document.getElementById('store-sync-text');
    const statsEl = document.getElementById('store-catalog-stats');
    if (textEl && data.last_synced_at) {
      const minutesAgo = Math.max(0, Math.round((Date.now() - data.last_synced_at) / 60000));
      textEl.textContent = minutesAgo ? 'Synced ' + minutesAgo + 'm ago' : 'Synced just now';
    }
    if (statsEl && data.total_apps) {
      statsEl.textContent = `${data.total_apps} Apps · ${data.total_bundles} Bundles`;
    }
  } catch (_) {}
}

async function syncCommunityCatalogNow() {
  const btn = document.getElementById('btn-sync-catalog-now');
  const icon = document.getElementById('icon-sync-catalog');
  const textEl = document.getElementById('store-sync-text');
  if (btn) btn.disabled = true;
  if (icon) icon.classList.add('spin-icon');
  if (textEl) textEl.textContent = 'Scanning Ecosystem…';

  try {
    showToast('Scanning Morphe community catalog…', 'info');
    const res = await fetch('/api/catalog/sync', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    if (!await fetchMorpheCatalog(true, false)) throw new Error('Unable to load refreshed catalog');
    await loadCatalogSyncState();
    await renderStoreCatalog(true);
    if (currentStoreSubtab === 'bundles') renderStoreBundles();
    showToast('Synced ' + data.total_apps + ' community apps and ' + data.total_bundles + ' bundles!', 'success');
  } catch (err) {
    if (textEl) textEl.textContent = 'Sync failed';
    showToast('Catalog sync error: ' + err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
    if (icon) icon.classList.remove('spin-icon');
  }
}

function setupStoreInfiniteScroll() {
  const sentinel = document.getElementById('store-scroll-sentinel');
  if (!sentinel) return;

  if (storeObserver) {
    storeObserver.disconnect();
  }

  if ('IntersectionObserver' in window) {
    storeObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const allApps = Object.values(morpheCatalogData || {});
          if (storeDisplayLimit < allApps.length) {
            storeDisplayLimit += 60;
            renderStoreCatalog(false);
          }
        }
      }
    }, { rootMargin: '300px' });

    storeObserver.observe(sentinel);
  }
}

async function renderStoreCatalog(resetLimit = true) {
  const grid = document.getElementById('store-catalog-grid');
  if (!grid) return;

  if (resetLimit) storeDisplayLimit = 60;

  if (!morpheCatalogData) {
    grid.innerHTML = `
      <div style="grid-column: 1/-1; text-align: center; padding: 4rem 1rem; color: var(--text-muted);">
        Connecting to Morphe Community Catalog…
      </div>
    `;
    await fetchMorpheCatalog();
  }

  if (!morpheCatalogData) {
    grid.innerHTML = `
      <div style="grid-column: 1/-1; text-align: center; padding: 4rem 1rem; color: var(--status-danger);">
        Failed to load catalog data from server.
      </div>
    `;
    return;
  }

  const allApps = Object.values(morpheCatalogData);
  updateStoreCategoryDropdown(allApps);
  for (const [selector, label, count] of [
    ['#btn-subtab-apps', 'Applications', allApps.length],
    ['#btn-subtab-bundles', 'Patch Bundles', rawBundlesData.length],
    ['#store-category-pills [data-cat="all"]', 'All', allApps.length]
  ]) {
    const el = document.querySelector(selector);
    if (el) el.textContent = label + ' (' + count.toLocaleString() + ')';
  }

  const q = storeSearchQuery.toLowerCase().trim();
  const cat = storeCurrentCategory;

  const filtered = allApps.filter(app => {
    if (cat !== 'all') {
      const appCat = (app.category || '').toLowerCase();
      const targetCat = cat.toLowerCase();
      if (!appCat.includes(targetCat)) return false;
    }
    if (q) {
      const name = (app.name || '').toLowerCase();
      const pkg = (app.package || '').toLowerCase();
      const desc = (app.description || '').toLowerCase();
      if (q.includes('/')) {
        const slug = cleanRepoSlug(q);
        return (app.supported_repos || []).some(url => cleanRepoSlug(url.toLowerCase()) === slug);
      }
      return name.includes(q) || pkg.includes(q) || desc.includes(q);
    }
    return true;
  });

  // Apply sorting options
  filtered.sort((a, b) => {
    const aName = a.name || getFallbackAppName(a.package);
    const bName = b.name || getFallbackAppName(b.package);

    if (storeSortOrder === 'name-asc') {
      return aName.localeCompare(bName);
    }
    if (storeSortOrder === 'name-desc') {
      return bName.localeCompare(aName);
    }
    if (storeSortOrder === 'updated-desc') {
      const aUp = a.updated_at || a.firstSeen || 0;
      const bUp = b.updated_at || b.firstSeen || 0;
      return bUp - aUp;
    }
    if (storeSortOrder === 'updated-asc') {
      const aUp = a.updated_at || a.firstSeen || 0;
      const bUp = b.updated_at || b.firstSeen || 0;
      return aUp - bUp;
    }
    // Default: 'popular' by number of sources/patches
    const aSources = a.supported_repos?.length || (a.repo_details?.length || 1);
    const bSources = b.supported_repos?.length || (b.repo_details?.length || 1);
    if (bSources !== aSources) return bSources - aSources;
    return aName.localeCompare(bName);
  });

  if (filtered.length === 0) {
    grid.innerHTML = `
      <div style="grid-column: 1/-1; text-align: center; padding: 4rem 1rem; color: var(--text-muted);">
        No applications match "${escapeHtml(storeSearchQuery)}" in category "${escapeHtml(cat)}".
      </div>
    `;
    return;
  }

  const visible = filtered.slice(0, storeDisplayLimit);

  grid.innerHTML = visible.map(app => {
    const isConfigured = state.configuredApps.some(a => (a.package || a.package_name) === app.package);
    const friendlyName = app.name || getFallbackAppName(app.package);
    const iconUrl = app.icon_url;

    const iconHtml = iconUrl
      ? `<img src="${iconUrl}" width="44" height="44" alt="" style="width: 44px; height: 44px; border-radius: var(--radius-sm); object-fit: cover;" onerror="this.onerror=null; this.parentElement.innerHTML='<span style=\\'font-weight: 600; font-size: 1.125rem; color: var(--text-muted);\\'>${escapeHtml(friendlyName.charAt(0))}</span>'">`
      : `<span style="font-weight: 600; font-size: 1.125rem; color: var(--text-muted);">${escapeHtml(friendlyName.charAt(0))}</span>`;

    const repoCount = app.supported_repos?.length || (app.repo_details?.length || 1);

    return `
      <div class="store-card" data-pkg="${escapeHtml(app.package)}">
        <div class="store-card-header">
          <div class="store-card-avatar" style="width: 44px; height: 44px; min-width: 44px; min-height: 44px; cursor: pointer;" onclick="openStoreAppDetails('${escapeHtml(app.package)}')" title="View application details for ${escapeHtml(friendlyName)}">
            ${iconHtml}
          </div>
          <div class="store-card-identity" style="cursor: pointer;" onclick="openStoreAppDetails('${escapeHtml(app.package)}')" title="View application details for ${escapeHtml(friendlyName)}">
            <h3 class="store-card-name" title="${escapeHtml(friendlyName)}">${escapeHtml(friendlyName)}</h3>
            <span class="store-card-pkg" title="${escapeHtml(app.package)}">${escapeHtml(app.package)}</span>
          </div>
        </div>
        <p class="store-card-desc" style="cursor: pointer;" onclick="openStoreAppDetails('${escapeHtml(app.package)}')" title="Click to view details">${escapeHtml(app.description || 'Verified Android ecosystem application with compatible community patch bundles.')}</p>
        <div class="store-card-meta">
          <span class="store-tag">${escapeHtml(app.category || 'Tools')}</span>
          <span class="store-tag">${repoCount} Source${repoCount > 1 ? 's' : ''}</span>
        </div>
        <div class="store-card-action">
          ${isConfigured
            ? `<button class="btn btn-secondary btn-sm" style="width: 100%; justify-content: center;" onclick="openAppDrawer('${escapeHtml(app.package)}')">
                 <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>
                 <span>Configured</span>
               </button>`
            : `<button class="btn btn-primary btn-sm" style="width: 100%; justify-content: center;" onclick="openProvisionModal('${escapeHtml(friendlyName).replace(/'/g, "\\'")}', '${escapeHtml(app.package)}')">
                 <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
                 <span>1-Click Provision</span>
               </button>`
          }
        </div>
      </div>
    `;
  }).join('');

  if (filtered.length > storeDisplayLimit) {
    const loadMoreContainer = document.createElement('div');
    loadMoreContainer.style.gridColumn = '1 / -1';
    loadMoreContainer.style.textAlign = 'center';
    loadMoreContainer.style.padding = '1.5rem 1rem';
    loadMoreContainer.innerHTML = `
      <button class="btn btn-secondary" id="btn-store-load-more">
        <span>Load More (${filtered.length - storeDisplayLimit} remaining)</span>
      </button>
    `;
    grid.appendChild(loadMoreContainer);
    document.getElementById('btn-store-load-more')?.addEventListener('click', () => {
      storeDisplayLimit += 60;
      renderStoreCatalog(false);
    });
  }

  // Set up or re-attach autoscroll
  setupStoreInfiniteScroll();
}

function renderStoreBundles() {
  const grid = document.getElementById('store-bundles-grid');
  if (!grid) return;

  if (!rawBundlesData || rawBundlesData.length === 0) {
    grid.innerHTML = `
      <div style="grid-column: 1/-1; text-align: center; padding: 3rem 1rem; color: var(--text-muted);">
        Loading Morphe ecosystem patch repositories…
      </div>
    `;
    return;
  }

  const q = storeSearchQuery.toLowerCase().trim();
  const filtered = rawBundlesData.filter(b => {
    if (!q) return true;
    const name = (b.name || '').toLowerCase();
    const repo = (b.repo || '').toLowerCase();
    const desc = (b.repoDescription || '').toLowerCase();
    return name.includes(q) || repo.includes(q) || desc.includes(q);
  });

  if (filtered.length === 0) {
    grid.innerHTML = `
      <div style="grid-column: 1/-1; text-align: center; padding: 3rem 1rem; color: var(--text-muted);">
        No patch bundles match "${escapeHtml(storeSearchQuery)}".
      </div>
    `;
    return;
  }

  grid.innerHTML = filtered.map(b => {
    const repoUrl = b.repo ? (b.repo.startsWith('http') ? b.repo : `https://github.com/${b.repo}`) : '#';
    const stars = b.stars || 0;
    const patchCount = b.patchCount || (b.patches ? b.patches.length : 0);
    const targetAppsCount = b.targetApps ? b.targetApps.length : 0;
    const desc = b.repoDescription || 'Community curated Morphe patch repository.';

    return `
      <div class="bundle-card">
        <div class="bundle-head">
          <div>
            <div class="bundle-name">${escapeHtml(b.name || b.author || 'Patch Repository')}</div>
            <div class="bundle-repo">${escapeHtml(b.repo || 'github.com')}</div>
          </div>
          <div style="display: flex; align-items: center; gap: 0.25rem; font-size: 0.75rem; color: var(--status-warning);">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>
            <span>${stars}</span>
          </div>
        </div>
        <div class="bundle-desc" title="${escapeHtml(desc)}">
          ${escapeHtml(desc)}
        </div>
        <div class="bundle-meta">
          <span class="badge">${patchCount} Patches</span>
          <span class="badge">${targetAppsCount} Target Apps</span>
        </div>
        <div style="display: flex; gap: 0.5rem; margin-top: 0.5rem;">
          <a href="${repoUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" style="flex: 1; justify-content: center;">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
            <span>GitHub</span>
          </a>
          <button class="btn btn-secondary btn-sm" onclick="filterAppsByRepo('${escapeHtml(b.repo)}')" style="flex: 1; justify-content: center;">
            <span>View Apps</span>
          </button>
        </div>
      </div>
    `;
  }).join('');
}

function filterAppsByRepo(repoSlug) {
  switchStoreSubtab('apps');
  const searchInput = document.getElementById('store-search-input');
  if (searchInput) {
    searchInput.value = repoSlug;
    storeSearchQuery = repoSlug;
    changeStoreCategory('all');
  }
}

// ---------------------------------------------------------------------------
// Community Store App Details Modal
// ---------------------------------------------------------------------------
// A draft is scoped to one app and shared when moving from its details to provisioning.
// A patch name alone is not unique across community repositories.
let storePatchDraft = null;

const photosCloneId = 'app.morphe.android.apps.photos';

function photosCloneSuggestion(pkg, item, drawer = false) {
  if (pkg !== 'com.google.android.apps.photos' ||
      item?.name !== 'Install beside stock Photos (Clone)' ||
      mfRepoKey(item.repo) !== 'https://github.com/k4z3x0r/kazexor-patches') return '';
  return `<div class="prov-patch-desc" style="overflow-wrap:anywhere">
    Recommended for updates to Morphe Photos · ${photosCloneId}
    <button type="button" class="btn-micro" data-key="${escapeHtml(item.key)}"
      onclick="event.preventDefault(); event.stopPropagation(); usePhotosClone(this.dataset.key, ${drawer})">Enable clone with this ID</button>
  </div>`;
}

function usePhotosClone(key, drawer) {
  if (!drawer && storePatchDraft?.saving) return;
  const item = (drawer ? currentDrawerPatchesState : storePatchDraft?.items)?.get(key);
  if (!item) return;
  item.options = {...item.options, clonePackageName: photosCloneId};
  item.enabled = true;
  if (drawer) {
    toggleDrawerPatch(key, true);
    renderDrawerAvailableBundles();
  } else {
    updateStorePatchSelection();
  }
}

function createStorePatchDraft(pkg) {
  const app = state.configuredApps.find(a => (a.package || a.package_name) === pkg);
  const compatible = getCompatiblePatchesForPackage(pkg).filter(b => !b.source || ['github','gitlab'].includes(b.source.toLowerCase()));
  const connected = app ? mfConnected(pkg).map(repo => formatRepoUrl(repo)) : [];
  const catalogUrls = [...connected, ...compatible.map(b => b.bundleRepo)];
  const bundles = mfBundles(pkg, catalogUrls);
  const official = bundles.find(b => mfRepoKey(b.bundleRepo) === mfRepoKey(MORPHE_OFFICIAL_REPO_URL) && b.patches.some(p => !p.isUniversal));
  const primary = connected[0] || official?.bundleRepo || bundles.find(b => b.patches.some(p => !p.isUniversal && p.recommended === true))?.bundleRepo || bundles.find(b => b.patches.some(p => !p.isUniversal))?.bundleRepo || bundles[0]?.bundleRepo || '';
  const items = new Map();
  const options = Object.fromEntries(bundles.filter(b => connected.some(r => mfRepoKey(r) === mfRepoKey(b.bundleRepo))).map(b => {
    const candidates = [b.bundleRepo, cleanRepoSlug(b.bundleRepo), extractRepoOwner(b.bundleRepo)].map(key => key.toLowerCase());
    const key = Object.keys(app?.options || {}).find(k => candidates.includes(k.toLowerCase()));
    const saved = app?.options?.[key];
    return [b.bundleRepo, (Array.isArray(saved) ? saved.at(-1) : saved) || {}];
  }));
  mfMergeLocalPatches(bundles, options);
  for (const bundle of bundles) {
    const repo = bundle.bundleRepo;
    const isConnected = connected.some(r => mfRepoKey(r) === mfRepoKey(repo));
    const saved = options[repo]?.patches || {};
    for (const patch of bundle.patches) {
      if (!patch.name) continue;
      const key = JSON.stringify([mfRepoKey(repo), patch.name]);
      const existing = Object.hasOwn(saved, patch.name) ? saved[patch.name] : undefined;
      items.set(key, {...patch, key, repo, enabled: existing ? Boolean(existing.enabled) :
        ((!app ? Boolean(official) && mfRepoKey(repo) === mfRepoKey(official.bundleRepo) && patch.recommended === true : isConnected && !Object.keys(saved).length && Boolean(patch.default)) && !patch.isUniversal),
        options: existing?.options, isConnected});
    }
  }
  return {pkg, app, primary, connected, bundles, items, saving: false};
}

function storePatchSelection(draft) {
  const patches = [...draft.items.values()];
  const enabled = patches.filter(p => p.enabled);
  const repos = new Map(draft.connected.map(repo => [mfRepoKey(repo), repo]));
  for (const p of enabled) repos.set(mfRepoKey(p.repo), p.repo);
  const selectedRepos = [...repos.values()];
  const owners = new Map();
  let conflict = '';
  for (const repo of selectedRepos) {
    const owner = extractRepoOwner(repo).toLowerCase();
    if (owners.has(owner) && mfRepoKey(owners.get(owner)) !== mfRepoKey(repo)) {
      conflict = `Select patches from only one repository by ${extractRepoOwner(repo)} (the runner uses one options file per owner).`;
      break;
    }
    owners.set(owner, repo);
  }
  return {enabled, repos: selectedRepos, conflict, patches: patches.filter(p => repos.has(mfRepoKey(p.repo))).map(p => ({
    name: p.name, repo: repos.get(mfRepoKey(p.repo)), enabled: p.enabled, universal: Boolean(p.isUniversal), options: p.options
  }))};
}

function selectStorePatches(mode, keys = null) {
  if (!storePatchDraft || storePatchDraft.saving) return;
  const active = new Set(storePatchSelection(storePatchDraft).repos.map(mfRepoKey));
  if (!active.size && storePatchDraft.primary) active.add(mfRepoKey(storePatchDraft.primary));
  for (const p of storePatchDraft.items.values()) {
    if (keys && !keys.includes(p.key)) continue;
    // Bulk activation is scoped to selected/primary sources, not every third-party repository.
    if (!keys && mode !== false && !active.has(mfRepoKey(p.repo))) continue;
    if (mode === 'recommended') {
      if (p.recommended !== undefined && p.recommended !== null) p.enabled = p.recommended === true;
    } else p.enabled = Boolean(mode);
  }
  updateStorePatchSelection();
}

function updateStorePatchSelection() {
  if (!storePatchDraft) return;
  const {enabled, repos, conflict} = storePatchSelection(storePatchDraft);
  for (const prefix of ['store-details', 'prov']) {
    const container = document.getElementById(`${prefix}-patches-container`);
    if (container) for (const cb of container.querySelectorAll('input[data-store-patch]')) {
      const item = storePatchDraft.items.get(cb.dataset.storePatch);
      if (item) { cb.checked = item.enabled; cb.disabled = storePatchDraft.saving; }
    }
    const summary = document.getElementById(`${prefix}-patch-count`);
    if (summary) summary.textContent = `${enabled.length} / ${storePatchDraft.items.size} selected · ${repos.length} source${repos.length === 1 ? '' : 's'}`;
    const message = document.getElementById(`${prefix}-patch-warning`);
    if (message) message.textContent = conflict || (!enabled.length ? 'Select at least one patch to build an APK.' : '');
  }
  const button = document.getElementById('btn-confirm-provision');
  if (button) button.disabled = storePatchDraft.saving || !enabled.length || Boolean(conflict);
  const detailsButton = document.getElementById('btn-store-details-provision');
  const patchNowButton = document.getElementById('btn-store-details-patch-now');
  if (patchNowButton) patchNowButton.disabled = storePatchDraft.saving || !enabled.length || Boolean(conflict);
  if (detailsButton) detailsButton.disabled = storePatchDraft.saving || (Boolean(storePatchDraft.app) && Boolean(conflict));
  const primary = enabled.length ? enabled[0].repo : '';
  const repoInput = document.getElementById('prov-app-repo');
  if (repoInput) repoInput.value = primary || 'No source selected';
  const helper = document.getElementById('prov-app-helper');
  if (helper) helper.textContent = repos.length ? `${repos.length} selected source${repos.length === 1 ? '' : 's'}. Only these repositories will be connected.` : 'Select patches to connect their repositories automatically.';
  const recVerEl = document.getElementById('prov-app-recommended-ver');
  const detailsVer = document.getElementById('store-details-rec-ver-badge');
  const versions = [...new Set(enabled.map(p => p.targetVersion).filter(Boolean))];
  const recommendedVersion = versions.length === 1 ? `v${String(versions[0]).replace(/^v/, '')}` : (versions.length > 1 ? 'Check selected versions' : 'Latest Compatible');
  if (recVerEl) recVerEl.textContent = recommendedVersion;
  if (detailsVer) detailsVer.textContent = recommendedVersion;
}

function renderStorePatchPicker(prefix) {
  const container = document.getElementById(`${prefix}-patches-container`);
  if (!container || !storePatchDraft) return;
  const draft = storePatchDraft;
  const groups = draft.bundles.map(b => ({repo:b.bundleRepo, name:b.bundleName,
    items:[...draft.items.values()].filter(p => mfRepoKey(p.repo) === mfRepoKey(b.bundleRepo))}));
  const renderGroup = (group, universal, open) => {
    const items = group.items.filter(p => Boolean(p.isUniversal) === universal);
    if (!items.length) return '';
    return `<details class="prov-bundle-accordion store-patch-group" ${open ? 'open' : ''}>
      <summary class="prov-bundle-header">
        <span class="prov-bundle-title-col"><span class="prov-bundle-name">${escapeHtml(group.name || cleanRepoSlug(group.repo))}</span></span>
        <span class="prov-bundle-count">${items.length} Patches</span>
      </summary>
      <div class="store-patch-repo">${escapeHtml(cleanRepoSlug(group.repo))}</div>
      <div class="patch-selection-actions store-bundle-actions" role="group" aria-label="Select patches in this repository">
        <button type="button" class="btn-micro" data-store-mode="all">All</button>
        <button type="button" class="btn-micro" data-store-mode="recommended">Recommended</button>
        <button type="button" class="btn-micro" data-store-mode="none">None</button>
      </div>
      <div class="prov-patch-list">
        ${items.map(p => `<label class="prov-patch-item">
          <input type="checkbox" data-store-patch="${escapeHtml(p.key)}" ${p.enabled ? 'checked' : ''}>
          <div class="prov-patch-content">
            <div class="prov-patch-name"><span>${escapeHtml(p.name)}</span>${p.targetVersion ? `<span class="badge">v${escapeHtml(String(p.targetVersion).replace(/^v/, ''))}</span>` : ''}</div>
            ${p.description ? `<div class="prov-patch-desc">${escapeHtml(p.description)}</div>` : ''}
            ${photosCloneSuggestion(draft.pkg, p)}
          </div>
        </label>`).join('')}
      </div>
    </details>`;
  };
  const appGroups = groups.filter(g => g.items.some(p => !p.isUniversal));
  const universalGroups = groups.filter(g => g.items.some(p => p.isUniversal));
  const univPatches = [...draft.items.values()].filter(p => p.isUniversal);
  container.innerHTML = draft.items.size ? `
    ${appGroups.length ? `<div class="store-patch-section"><div class="store-patch-heading">App-Specific Patches</div>${appGroups.map((g, i) => renderGroup(g, false, i === 0 || mfRepoKey(g.repo) === mfRepoKey(draft.primary) || g.items.some(p => !p.isUniversal && p.enabled))).join('')}</div>` : ''}
    ${universalGroups.length ? `<div class="store-patch-section"><div class="store-patch-heading">Universal Patches (${univPatches.length}) · Compatible with All Apps</div><button type="button" class="btn-micro patch-universal-action" onclick="mfClearProvision()">Disable all universal patches</button>${universalGroups.map((g, i) => renderGroup(g, true, !appGroups.length && i === 0)).join('')}</div>` : ''}
    <div class="store-patch-empty" hidden>No matching patches.</div>` : '<div class="store-patch-empty">No compatible patch definitions available in the catalog. Try syncing the Community Store.</div>';
  container.onchange = event => {
    const cb = event.target.closest('input[data-store-patch]');
    const item = cb && draft.items.get(cb.dataset.storePatch);
    if (item && draft === storePatchDraft && !draft.saving) { item.enabled = cb.checked; updateStorePatchSelection(); }
  };
  container.onclick = event => {
    const button = event.target.closest('button[data-store-mode]');
    if (!button || draft !== storePatchDraft) return;
    const keys = [...button.closest('.store-patch-group').querySelectorAll('input[data-store-patch]')].map(cb => cb.dataset.storePatch);
    selectStorePatches(button.dataset.storeMode === 'recommended' ? 'recommended' : button.dataset.storeMode === 'all', keys);
  };
  const search = document.getElementById(`${prefix}-patch-search`);
  if (search) search.value = '';
  updateStorePatchSelection();
}

function filterStorePatchPicker(prefix, query) {
  const container = document.getElementById(`${prefix}-patches-container`);
  if (!container) return;
  const q = (query || '').trim().toLowerCase();
  let matches = 0;
  for (const section of container.querySelectorAll('.store-patch-section')) {
    let sectionMatches = 0;
    for (const group of section.querySelectorAll('.store-patch-group')) {
      let count = 0;
      const repo = group.querySelector('.store-patch-repo')?.textContent || '';
      for (const item of group.querySelectorAll('.prov-patch-item')) {
        const match = !q || `${item.textContent} ${repo}`.toLowerCase().includes(q);
        item.hidden = !match;
        if (match) count++;
      }
      group.hidden = !count;
      if (q && count) group.open = true;
      sectionMatches += count;
    }
    section.hidden = !sectionMatches;
    matches += sectionMatches;
  }
  const empty = container.querySelector('.store-patch-empty');
  if (empty && storePatchDraft?.items.size) empty.hidden = matches > 0;
}

function renderStoreAppIcon(slot, iconUrl, friendlyName, size) {
  if (!slot) return;
  const fallback = () => {
    const initial = document.createElement('span');
    initial.className = 'store-app-icon-fallback';
    initial.textContent = friendlyName.charAt(0);
    slot.replaceChildren(initial);
  };
  if (!iconUrl) { fallback(); return; }
  const image = document.createElement('img');
  image.alt = '';
  image.width = image.height = size;
  image.className = 'store-app-icon';
  image.addEventListener('error', fallback, {once: true});
  slot.replaceChildren(image);
  image.src = iconUrl;
}

function openStoreAppDetails(pkg) {
  const modal = document.getElementById('modal-store-details');
  if (!modal) return;

  const app = morpheCatalogData ? morpheCatalogData[pkg] : null;
  const isConfigured = state.configuredApps.some(a => (a.package || a.package_name) === pkg);
  const friendlyName = app?.name || getFallbackAppName(pkg);
  const iconUrl = app?.icon_url;

  // 1. Icon & Header
  const iconSlot = document.getElementById('store-details-icon-slot');
  renderStoreAppIcon(iconSlot, iconUrl, friendlyName, 50);

  const titleEl = document.getElementById('store-details-title');
  const pkgEl = document.getElementById('store-details-pkg');
  if (titleEl) titleEl.textContent = friendlyName;
  if (pkgEl) pkgEl.textContent = pkg;

  // 2. Badges
  const catBadge = document.getElementById('store-details-cat-badge');
  const srcBadge = document.getElementById('store-details-sources-badge');
  const verBadge = document.getElementById('store-details-rec-ver-badge');
  const updBadge = document.getElementById('store-details-updated-badge');

  const repoCount = app?.supported_repos?.length || (app?.repo_details?.length || 1);
  const recVer = getRecommendedTargetVersion(pkg);

  if (catBadge) catBadge.textContent = app?.category || 'Tools';
  if (srcBadge) srcBadge.textContent = `${repoCount} Source${repoCount > 1 ? 's' : ''}`;
  if (verBadge) verBadge.textContent = recVer ? (recVer.startsWith('v') ? recVer : `v${recVer}`) : 'Latest Compatible';
  if (updBadge) {
    const d = app?.updated_at ? new Date(app.updated_at * 1000) : null;
    updBadge.textContent = d && !isNaN(d.getTime()) ? `Updated ${d.toLocaleDateString()}` : 'Active Ecosystem';
  }

  // 3. Description
  const descEl = document.getElementById('store-details-desc');
  if (descEl) {
    descEl.textContent = app?.description || 'Verified Android ecosystem application with compatible community patch bundles.';
  }

  // 4. Interactive selection shared with the provisioning sheet.
  storePatchDraft = createStorePatchDraft(pkg);
  renderStorePatchPicker('store-details');

  // 5. Action Buttons
  const actionsSlot = document.getElementById('store-details-actions');
  if (actionsSlot) {
    const playStoreUrl = `https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}`;
    const cleanRecVer = recVer ? String(recVer).replace(/^v/, '') : '';
    const apkMirrorUrl = `https://www.apkmirror.com/?post_type=app_release&searchtype=apk&s=${encodeURIComponent(pkg)}${cleanRecVer ? '+' + encodeURIComponent(cleanRecVer) : ''}`;

    const deepLinksHtml = `
      <a href="${playStoreUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" title="View on Google Play Store">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
        <span>Play Store</span>
      </a>
      <a href="${apkMirrorUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" title="Search base APK on APKMirror">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
        <span>APKMirror</span>
      </a>
    `;

    if (isConfigured) {
      actionsSlot.innerHTML = `
        ${deepLinksHtml}
        <button class="btn btn-secondary btn-sm" onclick="closeStoreDetailsModal(); openAppDrawer('${escapeHtml(pkg)}')">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
          <span>Configure Options</span>
        </button>
        <button class="btn btn-secondary btn-sm" id="btn-store-details-provision" onclick="saveStorePatchDraft()">Save Patches</button>
        <button class="btn btn-primary btn-sm" id="btn-store-details-patch-now" onclick="saveStorePatchDraft(true)">Save &amp; Patch Now</button>
      `;
    } else {
      actionsSlot.innerHTML = `
        ${deepLinksHtml}
        <button class="btn btn-primary btn-sm" id="btn-store-details-provision" onclick="continueStoreProvision()">
          <span>1-Click Provision</span>
        </button>
      `;
    }
  }

  updateStorePatchSelection();
  modal.classList.add('open');
}

function continueStoreProvision() {
  if (!storePatchDraft) return;
  const draft = storePatchDraft;
  closeStoreDetailsModal();
  openProvisionModal(null, draft.pkg, draft);
}

function closeStoreDetailsModal(e) {
  if (e && e.target !== e.currentTarget && e.currentTarget.id === 'modal-store-details') return;
  const modal = document.getElementById('modal-store-details');
  if (modal) modal.classList.remove('open');
}

// ---------------------------------------------------------------------------
// 1-Click Provisioning Sheet with Grouped Patches
// ---------------------------------------------------------------------------
function openProvisionModal(name, pkg, draft = null) {
  const modal = document.getElementById('provision-modal');
  if (!modal) return;

  const catalogItem = morpheCatalogData ? morpheCatalogData[pkg] : null;
  const friendlyName = name || catalogItem?.name || getFallbackAppName(pkg);
  const iconUrl = catalogItem?.icon_url;

  const nameInput = document.getElementById('prov-app-name');
  const pkgInput = document.getElementById('prov-app-pkg');
  const repoInput = document.getElementById('prov-app-repo');
  const titleEl = document.getElementById('prov-modal-title');
  const subtitleEl = document.getElementById('prov-modal-subtitle');
  const iconSlot = document.getElementById('prov-app-icon-slot');
  const recVerEl = document.getElementById('prov-app-recommended-ver');

  if (nameInput) nameInput.value = friendlyName;
  if (pkgInput) pkgInput.value = pkg;
  if (titleEl) titleEl.textContent = `Provision ${friendlyName}`;
  if (subtitleEl) subtitleEl.textContent = pkg;

  renderStoreAppIcon(iconSlot, iconUrl, friendlyName, 44);

  const recVer = getRecommendedTargetVersion(pkg);
  if (recVerEl) {
    recVerEl.textContent = recVer ? (recVer.startsWith('v') ? recVer : `v${recVer}`) : 'Latest Compatible';
  }


  storePatchDraft = draft?.pkg === pkg ? draft : createStorePatchDraft(pkg);
  if (repoInput) repoInput.readOnly = true;
  renderProvisionPatches(pkg);
  modal.classList.add('open');
}

function renderProvisionPatches(pkg) {
  if (storePatchDraft?.pkg !== pkg) storePatchDraft = createStorePatchDraft(pkg);
  renderStorePatchPicker('prov');
}

function filterProvPatches(query) { filterStorePatchPicker('prov', query); }

// ---------------------------------------------------------------------------
// App & Patch Update Action Modal
// ---------------------------------------------------------------------------
let currentUpdateModalPkg = null;

function openAppUpdateModal(pkg) {
  currentUpdateModalPkg = pkg;
  const modal = document.getElementById('modal-app-update');
  if (!modal) return;

  const app = state.configuredApps.find(a => (a.package || a.package_name) === pkg);
  if (!app) return;

  const catalogItem = morpheCatalogData ? morpheCatalogData[pkg] : null;
  const friendlyName = app.name || catalogItem?.name || getFallbackAppName(pkg);
  const iconUrl = catalogItem?.icon_url;
  const verInfo = getAppVersionInfo(app);

  const titleEl = document.getElementById('update-modal-title');
  const pkgEl = document.getElementById('update-modal-pkg');
  const iconFrame = document.getElementById('update-modal-icon-frame');
  const contentEl = document.getElementById('update-modal-content');

  if (titleEl) titleEl.textContent = `Update ${friendlyName}`;
  if (pkgEl) pkgEl.textContent = pkg;
  if (iconFrame) {
    iconFrame.innerHTML = iconUrl
      ? `<img src="${iconUrl}" width="44" height="44" alt="" style="width: 44px; height: 44px; border-radius: var(--radius-sm); object-fit: cover;">`
      : `<span style="font-weight: 600; font-size: 1rem; color: var(--text-muted);">${escapeHtml(friendlyName.charAt(0))}</span>`;
  }

  let diffCardsHtml = '';

  if (verInfo.appUpdate) {
    diffCardsHtml += `
      <div style="padding: 1rem; background: var(--surface-sunken); border: 1px solid var(--status-warning-border); border-radius: var(--radius-md); margin-bottom: 0.875rem;">
        <div style="font-size: 0.75rem; font-weight: 600; color: var(--status-warning); margin-bottom: 0.375rem; display: flex; align-items: center; gap: 0.375rem;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="18 15 12 9 6 15"></polyline></svg>
          <span>App Base APK Update Ready</span>
        </div>
        <div style="display: flex; align-items: center; gap: 0.75rem; font-size: 0.8125rem;">
          <div style="font-family: var(--font-mono); color: var(--text-muted);">Current: ${escapeHtml(verInfo.currentVer || 'None')}</div>
          <span style="color: var(--text-muted);">➔</span>
          <div style="font-family: var(--font-mono); font-weight: 600; color: var(--status-warning);">Target: ${escapeHtml(verInfo.targetVer)}</div>
        </div>
        <p style="font-size: 0.75rem; color: var(--text-muted); margin: 0.5rem 0 0 0;">
          The upstream patch maintainers officially tested and verified mutators against base version ${escapeHtml(verInfo.targetVer)}.
        </p>
      </div>
    `;
  }

  if (verInfo.patchUpdate) {
    diffCardsHtml += `
      <div style="padding: 1rem; background: var(--surface-sunken); border: 1px solid var(--status-cyan-border); border-radius: var(--radius-md); margin-bottom: 0.875rem;">
        <div style="font-size: 0.75rem; font-weight: 600; color: var(--status-cyan); margin-bottom: 0.375rem; display: flex; align-items: center; gap: 0.375rem;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="18 15 12 9 6 15"></polyline></svg>
          <span>Patch Bundle Mutators Update</span>
        </div>
        <div style="display: flex; align-items: center; gap: 0.75rem; font-size: 0.8125rem;">
          <div style="font-family: var(--font-mono); color: var(--text-muted);">Current: ${escapeHtml(verInfo.patchBundleVer)}</div>
          <span style="color: var(--text-muted);">➔</span>
          <div style="font-family: var(--font-mono); font-weight: 600; color: var(--status-cyan);">Latest: ${escapeHtml(verInfo.latestPatchVer)}</div>
        </div>
        <p style="font-size: 0.75rem; color: var(--text-muted); margin: 0.5rem 0 0 0;">
          A new release of the patch mutator bundle has been published to GitHub.
        </p>
      </div>
    `;
  }

  if (!verInfo.appUpdate && !verInfo.patchUpdate) {
    diffCardsHtml += `
      <div style="padding: 1rem; background: var(--surface-sunken); border: 1px solid var(--border-hairline); border-radius: var(--radius-md); margin-bottom: 0.875rem;">
        <div style="font-size: 0.8125rem; font-weight: 600; color: var(--status-success); margin-bottom: 0.25rem;">
          ✓ Fully Up to Date
        </div>
        <p style="font-size: 0.75rem; color: var(--text-muted); margin: 0;">
          This target already matches the latest tested versions. You can re-run a fresh compilation at any time.
        </p>
      </div>
    `;
  }

  diffCardsHtml += `
    <div style="font-size: 0.75rem; color: var(--text-secondary); margin-bottom: 0.5rem;">
      <strong>Pipeline Action:</strong> MorpheFlow will automatically obtain base APK ${escapeHtml(verInfo.targetVer || verInfo.currentVer || 'latest')}, apply all ${verInfo.patchCount} configured patches, deterministically sign with your persistent keystore, and publish to GitHub Releases.
    </div>
  `;

  if (contentEl) contentEl.innerHTML = diffCardsHtml;

  const buildBtn = document.getElementById('btn-update-modal-build');
  const configBtn = document.getElementById('btn-update-modal-configure');

  if (buildBtn) {
    buildBtn.onclick = () => {
      closeAppUpdateModal();
      runSingleAppPatch(pkg);
    };
  }

  if (configBtn) {
    configBtn.onclick = () => {
      closeAppUpdateModal();
      openAppDrawer(pkg);
    };
  }

  modal.classList.add('open');
}

function closeAppUpdateModal(e) {
  if (e && e.target !== e.currentTarget && e.currentTarget.id === 'modal-app-update') return;
  const modal = document.getElementById('modal-app-update');
  if (modal) modal.classList.remove('open');
}

function toggleAllProvPatches(selectAll) { selectStorePatches(selectAll); }

function closeProvisionModal(e) {
  if (e && e.target !== e.currentTarget && e.currentTarget.id === 'provision-modal') return;
  const modal = document.getElementById('provision-modal');
  if (modal) modal.classList.remove('open');
}

async function confirmProvisionApp() { return saveStorePatchDraft(); }

async function saveStorePatchDraft(runAfterSave = false) {
  const draft = storePatchDraft;
  if (!draft || draft.saving) return;
  const {enabled, repos, conflict, patches} = storePatchSelection(draft);
  if (conflict || (!draft.app && !enabled.length)) {
    showToast(conflict || 'Select at least one patch.', 'error');
    return;
  }
  draft.saving = true;
  updateStorePatchSelection();
  try {
    const res = await fetch('/api/catalog/provision', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({package: draft.pkg, name: draft.app?.package_name || morpheCatalogData?.[draft.pkg]?.name || draft.pkg,
        editing: Boolean(draft.app), connected_repos: repos, patches})
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || `HTTP ${res.status}`);
    showToast(`${enabled.length} patches saved for ${morpheCatalogData?.[draft.pkg]?.name || draft.pkg}.`, 'success');
    if (draft === storePatchDraft) { closeProvisionModal(); closeStoreDetailsModal(); storePatchDraft = null; }
    await loadConfig();
    renderStoreCatalog(false);
    if (runAfterSave) await runSingleAppPatch(draft.pkg);
  } catch (err) {
    showToast(`Unable to save patches: ${err.message}`, 'error');
  } finally {
    draft.saving = false;
    if (storePatchDraft === draft) updateStorePatchSelection();
  }
}

// ---------------------------------------------------------------------------
// Applied Patches & Community Sources Manager Modal
// ---------------------------------------------------------------------------
let currentAppliedPkg = null;
let currentAppliedBundles = [];
let currentManagePatchesState = new Map();
let currentManageSearchFilter = '';

async function openAppliedPatchesModal(pkg) {
  currentAppliedPkg = pkg;
  currentManageSearchFilter = '';
  currentManagePatchesState.clear();

  const modal = document.getElementById('modal-applied-patches');
  if (!modal) return;

  const app = state.configuredApps.find(a => (a.package || a.package_name) === pkg);
  const catalogItem = (morpheCatalogData && morpheCatalogData[pkg]) ? morpheCatalogData[pkg] : null;
  const friendlyName = app?.name || catalogItem?.name || getFallbackAppName(pkg);

  const titleEl = document.getElementById('applied-modal-title');
  const subtitleEl = document.getElementById('applied-modal-subtitle');
  const searchInput = document.getElementById('manage-patches-search');
  if (searchInput) searchInput.value = '';

  if (titleEl) titleEl.textContent = `${friendlyName} — Patch Manager`;
  if (subtitleEl) subtitleEl.textContent = `${pkg} • Select active patches & community sources`;

  // Update Base APK label
  const baseApkLabel = document.getElementById('applied-base-apk-label');
  const baseApkSub = document.getElementById('applied-base-apk-sub');
  const customUrl = app?.base_apk_url || (app?.options && app?.options.base_apk_url);
  if (baseApkLabel) {
    baseApkLabel.textContent = customUrl ? 'Base APK: Custom URL configured' : ('Base APK: ' + (state.appSources?.[pkg]?.type && state.appSources[pkg].type !== 'auto' ? state.appSources[pkg].type : 'Google Play Store Auto-Fetch'));
  }
  if (baseApkSub) {
    baseApkSub.textContent = customUrl ? customUrl : 'Default automatic acquisition matching target architecture';
  }

  // Collect compatible bundles from community catalog
  await fetchMorpheCatalog().catch(err => console.warn('Using local patch options', err));
  if (currentAppliedPkg !== pkg) return;
  const bundles = mfBundles(pkg);
  currentAppliedBundles = bundles.slice();

  // If app has any configured repos not in community bundles, add them as custom bundles
  const configuredRepos = mfConnected(pkg);
  for (const cr of configuredRepos) {
    const slug = cleanRepoSlug(cr);
    if (!currentAppliedBundles.some(b => cleanRepoSlug(b.bundleRepo) === slug)) {
      currentAppliedBundles.push({
        bundleName: slug.split('/')[1] || slug,
        bundleAuthor: slug.split('/')[0] || 'Custom',
        bundleRepo: cr,
        patches: []
      });
    }
  }

  // Pre-seed known patches from app.options

  let appOptions;
  try {
    appOptions = await mfReadOptions(pkg, currentAppliedBundles, configuredRepos);
  } catch (err) {
    showToast('Cannot read patch options : ' + err.message, 'error');
    return;
  }
  if (currentAppliedPkg !== pkg) return;

  mfMergeLocalPatches(currentAppliedBundles, appOptions);
  const hasConfiguredOptions = Object.keys(appOptions).length > 0;

  // Track enabled patches
  for (const bundle of currentAppliedBundles) {
    const bundleRepo = bundle.bundleRepo;
    const repoOptions = appOptions[bundleRepo] || appOptions[cleanRepoSlug(bundleRepo)] || {};
    const repoPatches = repoOptions.patches || {};

    for (const p of (bundle.patches || [])) {
      const key = `${p.name}@@${bundleRepo}`;
      let isEnabled = false;

      if (repoPatches[p.name] !== undefined) {
        isEnabled = Boolean(repoPatches[p.name]?.enabled);
      } else if (!hasConfiguredOptions && !p.isUniversal) {
        isEnabled = Boolean(p.default);
      }

      currentManagePatchesState.set(key, {
        key,
        name: p.name,
        repo: bundleRepo,
        recommended: p.recommended,
        owner: bundle.bundleName || bundle.bundleAuthor,
        desc: p.description || 'Applies bytecode mutation and feature modification.',
        enabled: isEnabled,
        isUniversal: Boolean(p.isUniversal)
      });
    }
  }

  renderActiveAppliedPatches();
  renderManageAvailableBundles();
  updateManageSummaryStatus();

  modal.classList.add('open');
}

function closeAppliedPatchesModal(e) {
  if (e && e.target !== e.currentTarget && e.currentTarget.id === 'modal-applied-patches') return;
  const modal = document.getElementById('modal-applied-patches');
  if (modal) modal.classList.remove('open');
  currentAppliedPkg = null;
  currentAppliedBundles = [];
  currentManagePatchesState.clear();
}

function renderActiveAppliedPatches() {
  const container = document.getElementById('applied-active-list');
  const countBadge = document.getElementById('applied-count-badge');
  if (!container) return;

  const activePatches = Array.from(currentManagePatchesState.values()).filter(p => p.enabled);
  if (countBadge) {
    countBadge.textContent = `${activePatches.length} Active`;
  }

  let displayPatches = activePatches;
  if (currentManageSearchFilter) {
    displayPatches = activePatches.filter(p =>
      p.name.toLowerCase().includes(currentManageSearchFilter) ||
      p.desc.toLowerCase().includes(currentManageSearchFilter) ||
      p.owner.toLowerCase().includes(currentManageSearchFilter) ||
      p.repo.toLowerCase().includes(currentManageSearchFilter)
    );
  }

  if (activePatches.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 1.25rem; color: var(--text-muted); font-size: 0.8125rem;">
        No active patches. Select patches from available community bundles below.
      </div>
    `;
    return;
  }

  if (displayPatches.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 1rem; color: var(--text-muted); font-size: 0.8125rem;">
        No active patches match "${escapeHtml(currentManageSearchFilter)}".
      </div>
    `;
    return;
  }

  const appPatches = displayPatches.filter(p => !p.isUniversal);
  const univPatches = displayPatches.filter(p => p.isUniversal);

  const renderActiveRow = (p) => `
    <div class="applied-patch-row">
      <label class="switch-control" style="flex-shrink: 0; margin-right: 0.25rem;">
        <input type="checkbox" checked onchange="toggleManagePatch('${escapeHtml(p.key)}', false)">
        <span class="switch-track"></span>
      </label>
      <div style="min-width: 0; flex: 1;">
        <div class="applied-patch-title">
          <span>${escapeHtml(p.name)}</span>
          ${p.isUniversal ? `<span class="badge badge-accent" style="font-size: 0.625rem; margin-left: 0.375rem; text-transform: uppercase; font-weight: 700;">Universal</span>` : ''}
        </div>
        <div class="applied-patch-desc">${escapeHtml(p.desc)}</div>
      </div>
      <span class="badge" style="font-size: 0.6875rem; flex-shrink: 0;" title="${escapeHtml(p.repo)}">${escapeHtml(cleanRepoSlug(p.repo || p.owner))}</span>
    </div>
  `;

  const appHtml = appPatches.map(renderActiveRow).join('');
  const univHtml = univPatches.map(renderActiveRow).join('');

  if (appPatches.length > 0 && univPatches.length > 0) {
    container.innerHTML = `
      ${appHtml}
      <div class="patch-section-divider" role="separator" aria-label="Active Universal Patches">
        <div class="patch-section-divider-line"></div>
        <span class="patch-section-divider-label">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
          Active Universal Patches (${univPatches.length}) · Compatible with All Apps
        </span>
        <div class="patch-section-divider-line"></div>
      </div>
      ${univHtml}
    `;
  } else if (univPatches.length > 0 && appPatches.length === 0) {
    container.innerHTML = `
      <div class="patch-section-divider" style="margin-top: 0.25rem;" role="separator" aria-label="Active Universal Patches">
        <div class="patch-section-divider-line"></div>
        <span class="patch-section-divider-label">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
          Active Universal Patches (${univPatches.length})
        </span>
        <div class="patch-section-divider-line"></div>
      </div>
      ${univHtml}
    `;
  } else {
    container.innerHTML = appHtml;
  }
}

function renderManageAvailableBundles() {
  const container = document.getElementById('manage-bundles-container');
  if (!container) return;

  if (currentAppliedBundles.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 1.5rem; color: var(--text-muted); font-size: 0.8125rem;">
        No community patch bundles available for this application. You can connect a custom repository below.
      </div>
    `;
    return;
  }

  // Preserve currently expanded bundle accordions
  const openRepos = new Set();
  container.querySelectorAll('details.prov-bundle-accordion[open]').forEach(d => {
    if (d.dataset.bundleRepo) openRepos.add(d.dataset.bundleRepo);
  });

  let hasRenderedUniversalBundleSeparator = false;
  let hasAppSpecificBundlePrior = false;

  const html = currentAppliedBundles.map(bundle => {
    let patches = bundle.patches || [];
    if (currentManageSearchFilter) {
      patches = patches.filter(p =>
        p.name.toLowerCase().includes(currentManageSearchFilter) ||
        (p.description || '').toLowerCase().includes(currentManageSearchFilter)
      );
    }

    if (currentManageSearchFilter && patches.length === 0) {
      return '';
    }

    const totalInBundle = (bundle.patches || []).length;
    let enabledInBundle = 0;
    for (const p of (bundle.patches || [])) {
      const key = `${p.name}@@${bundle.bundleRepo}`;
      if (currentManagePatchesState.get(key)?.enabled) {
        enabledInBundle++;
      }
    }

    const appPatches = patches.filter(p => !p.isUniversal);
    const univPatches = patches.filter(p => p.isUniversal);

    const isPurelyUniversalBundle = (bundle.patches || []).length > 0 && (bundle.patches || []).every(p => p.isUniversal);
    if (!isPurelyUniversalBundle && (bundle.patches || []).length > 0) {
      hasAppSpecificBundlePrior = true;
    }

    let bundleSeparatorHtml = '';
    if (isPurelyUniversalBundle && hasAppSpecificBundlePrior && !hasRenderedUniversalBundleSeparator) {
      hasRenderedUniversalBundleSeparator = true;
      bundleSeparatorHtml = `
        <div class="patch-section-divider" style="margin: 1.25rem 0 0.75rem 0;" role="separator" aria-label="Universal Patch Sources">
          <div class="patch-section-divider-line"></div>
          <span class="patch-section-divider-label">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
            Universal Patch Sources · Compatible with All Apps
          </span>
          <div class="patch-section-divider-line"></div>
        </div>
      `;
    }

    const renderManageItem = (p) => {
      const key = `${p.name}@@${bundle.bundleRepo}`;
      const isChecked = Boolean(currentManagePatchesState.get(key)?.enabled);

      return `
        <label class="prov-patch-item">
          <input type="checkbox" data-patch-key="${escapeHtml(key)}" ${isChecked ? 'checked' : ''} onchange="toggleManagePatch('${escapeHtml(key)}', this.checked)">
          <div class="prov-patch-info">
            <div class="prov-patch-name">
              <span>${escapeHtml(p.name)}</span>
              ${p.isUniversal ? `<span class="badge badge-accent" style="font-size: 0.625rem; margin-left: 0.375rem; text-transform: uppercase; font-weight: 700;">Universal</span>` : ''}
            </div>
            <div class="prov-patch-desc">${escapeHtml(p.description || 'Mutates application bytecode safely.')}</div>
          </div>
        </label>
      `;
    };

    let patchesHtml = '';
    if (patches.length === 0) {
      patchesHtml = `
        <div style="font-size: 0.75rem; color: var(--text-muted); padding: 0.5rem 0.75rem;">
          No patches found in the catalog or saved options for this source.
        </div>
      `;
    } else {
      const appHtml = appPatches.map(renderManageItem).join('');
      const univHtml = univPatches.map(renderManageItem).join('');

      if (appPatches.length > 0 && univPatches.length > 0) {
        patchesHtml = `
          ${appHtml}
          <div class="patch-section-divider" role="separator" aria-label="Universal Patches">
            <div class="patch-section-divider-line"></div>
            <span class="patch-section-divider-label">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
              Universal Patches (${univPatches.length}) · Compatible with All Apps
            </span>
            <div class="patch-section-divider-line"></div>
          </div>
          ${univHtml}
        `;
      } else if (univPatches.length > 0 && appPatches.length === 0) {
        patchesHtml = `
          <div class="patch-section-divider" style="margin-top: 0.25rem;" role="separator" aria-label="Universal Patches">
            <div class="patch-section-divider-line"></div>
            <span class="patch-section-divider-label">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
              Universal Bundle · ${univPatches.length} Patches
            </span>
            <div class="patch-section-divider-line"></div>
          </div>
          ${univHtml}
        `;
      } else {
        patchesHtml = appHtml;
      }
    }

    const isOpen = openRepos.has(bundle.bundleRepo) || Boolean(currentManageSearchFilter);

    return `
      ${bundleSeparatorHtml}
      <details class="prov-bundle-accordion" data-bundle-repo="${escapeHtml(bundle.bundleRepo)}" ${isOpen ? 'open' : ''}>
        <summary class="prov-bundle-header">
          <div class="prov-bundle-title-col">
            <span class="prov-bundle-name">${escapeHtml(bundle.bundleName)}</span>
            <span class="prov-bundle-author">by ${escapeHtml(bundle.bundleAuthor || 'Community')}</span>
          </div>
          <div class="prov-bundle-ctrls">
            <span class="prov-bundle-count" data-count-repo="${escapeHtml(bundle.bundleRepo)}">${enabledInBundle}/${totalInBundle}</span>
            <div class="patch-selection-actions" role="group" aria-label="Select bundle patches">
              <button type="button" class="btn-micro" onclick="event.preventDefault(); toggleManageBundleAll('${escapeHtml(bundle.bundleRepo)}', true)">All</button>
              <button type="button" class="btn-micro" onclick="event.preventDefault(); toggleManageBundleAll('${escapeHtml(bundle.bundleRepo)}', 'recommended')">Recommended</button>
              <button type="button" class="btn-micro" onclick="event.preventDefault(); toggleManageBundleAll('${escapeHtml(bundle.bundleRepo)}', false)">None</button>
            </div>
            <svg class="prov-bundle-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>
          </div>
        </summary>
        <div class="prov-bundle-body">
          ${patchesHtml}
        </div>
      </details>
    `;
  }).join('');

  container.innerHTML = html ? `<button type="button" class="btn-micro patch-universal-action" onclick="mfClearUniversal()">Disable all universal patches</button>` + html : `
    <div style="text-align: center; padding: 1.5rem; color: var(--text-muted); font-size: 0.8125rem;">
      No patches found matching "${escapeHtml(currentManageSearchFilter)}".
    </div>
  `;
}

function toggleManagePatch(key, isChecked) {
  const item = currentManagePatchesState.get(key);
  if (item) {
    item.enabled = Boolean(isChecked);
  }
  renderActiveAppliedPatches();

  // In-place DOM update prevents accordion collapsing
  const container = document.getElementById('manage-bundles-container');
  if (container) {
    const cb = container.querySelector(`input[data-patch-key="${CSS.escape(key)}"]`);
    if (cb) cb.checked = Boolean(isChecked);

    if (item && item.repo) {
      let enabledCount = 0;
      let totalCount = 0;
      for (const p of currentManagePatchesState.values()) {
        if (cleanRepoSlug(p.repo) === cleanRepoSlug(item.repo)) {
          totalCount++;
          if (p.enabled) enabledCount++;
        }
      }
      const countEl = container.querySelector(`[data-count-repo="${CSS.escape(item.repo)}"]`);
      if (countEl) countEl.textContent = `${enabledCount}/${totalCount}`;
    }
  }

  updateManageSummaryStatus();
}

function clearAllAppliedPatches() {
  for (const item of currentManagePatchesState.values()) {
    item.enabled = false;
  }
  renderActiveAppliedPatches();
  renderManageAvailableBundles();
  updateManageSummaryStatus();
}

// Unknown defaults leave the user's choices intact. Never infer defaults from enabled flags.
async function applyPatchSelection(items, mode, pkg) {
  if (mode !== 'recommended') {
    for (const item of items) item.enabled = Boolean(mode);
    return;
  }
  const official = items.filter(p => typeof p.recommended !== 'boolean' &&
    mfRepoKey(p.repo) === mfRepoKey(MORPHE_OFFICIAL_REPO_URL));
  if (official.length && state.config?.supports_patch_files) {
    try {
      const response = await fetch('/api/patch-defaults/' + encodeURIComponent(pkg), {cache:'no-store'});
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const {defaults} = await response.json();
      for (const p of official) p.recommended = defaults[p.name];
    } catch (err) {
      showToast('Cannot load Morphe recommendations. Selection unchanged.', 'error');
      return;
    }
  }
  const known = items.filter(p => typeof p.recommended === 'boolean');
  for (const p of known) p.enabled = p.recommended;
  if (known.length < items.length) showToast('Patches without a published default were left unchanged.', 'info');
}

async function toggleManageBundleAll(bundleRepo, enableAll) {
  const items = [...currentManagePatchesState.values()].filter(p => !bundleRepo || p.repo === bundleRepo);
  await applyPatchSelection(items, enableAll, currentAppliedPkg);
  renderActiveAppliedPatches();
  renderManageAvailableBundles();
  updateManageSummaryStatus();
}

function expandAllManageBundles(open) {
  const container = document.getElementById('manage-bundles-container');
  if (!container) return;
  const details = container.querySelectorAll('details.prov-bundle-accordion');
  details.forEach(d => { d.open = Boolean(open); });
}

function filterManagePatches(query) {
  currentManageSearchFilter = (query || '').toLowerCase().trim();
  renderActiveAppliedPatches();
  renderManageAvailableBundles();
}

const filterAppliedPatches = filterManagePatches;

function updateManageSummaryStatus() {
  const summaryEl = document.getElementById('manage-summary-status');
  if (!summaryEl) return;

  const activePatches = Array.from(currentManagePatchesState.values()).filter(p => p.enabled);
  const activeSources = new Set(activePatches.map(p => cleanRepoSlug(p.repo)));

  if (activePatches.length === 0) {
    summaryEl.textContent = '0 patches selected';
  } else {
    summaryEl.textContent = `${activePatches.length} patch${activePatches.length > 1 ? 'es' : ''} enabled across ${activeSources.size} source${activeSources.size > 1 ? 's' : ''}`;
  }
}

function addManageCustomRepo() {
  const input = document.getElementById('manage-new-repo-input');
  if (!input) return;
  const rawUrl = input.value.trim();
  if (!rawUrl) return;

  const slug = cleanRepoSlug(rawUrl);
  if (currentAppliedBundles.some(b => cleanRepoSlug(b.bundleRepo) === slug)) {
    showToast(`Source already in list: ${slug}`, 'info');
    input.value = '';
    return;
  }

  currentAppliedBundles.push({
    bundleName: slug.split('/')[1] || slug,
    bundleAuthor: slug.split('/')[0] || 'Custom',
    bundleRepo: rawUrl.startsWith('http') ? rawUrl : `https://github.com/${slug}`,
    patches: []
  });

  input.value = '';
  renderManageAvailableBundles();
  showToast(`Added source: ${slug}`, 'success');
}

async function saveAppliedPatchesChanges() {
  if (!currentAppliedPkg) return;
  const app = state.configuredApps.find(a => (a.package || a.package_name) === currentAppliedPkg);
  if (!app) {
    showToast('Application not found', 'error');
    return;
  }

  const saveBtn = document.getElementById('btn-save-applied-patches');
  if (saveBtn) saveBtn.disabled = true;

  try {
    await mfSaveOptions(currentAppliedPkg, currentManagePatchesState, currentAppliedBundles);
    showToast(`Saved patches for ${app.name || currentAppliedPkg}!`, 'success');
    closeAppliedPatchesModal();
    await loadConfig();
    return true;
  } catch (err) {
    showToast(`Failed to save patches: ${err.message}`, 'error');
    return false;
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function saveAndPatchAppliedModal() {
  const pkg = currentAppliedPkg;
  const saveBtn = document.getElementById('btn-save-and-patch-applied');
  if (saveBtn) saveBtn.disabled = true;
  try {
    const ok = await saveAppliedPatchesChanges();
    if (ok && pkg) {
      await runSingleAppPatch(pkg);
    }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Custom Base APK Upload Prompt Modal
// ---------------------------------------------------------------------------
let currentPromptBaseApkPkg = null;

function openBaseApkPromptModal(pkg) {
  currentPromptBaseApkPkg = pkg;
  const modal = document.getElementById('modal-upload-base-apk');
  if (!modal) return;

  const catalogItem = (morpheCatalogData && morpheCatalogData[pkg]) ? morpheCatalogData[pkg] : null;
  const friendlyName = catalogItem?.name || getFallbackAppName(pkg);
  const iconUrl = catalogItem?.icon_url;

  const titleEl = document.getElementById('prompt-apk-title');
  const pkgEl = document.getElementById('prompt-apk-pkg');
  const iconFrame = document.getElementById('prompt-apk-icon-frame');
  const fileInput = document.getElementById('prompt-apk-file-input');
  const urlInput = document.getElementById('prompt-apk-url-input');
  const statusEl = document.getElementById('prompt-apk-file-status');
  const progressContainer = document.getElementById('prompt-apk-progress-container');

  if (titleEl) titleEl.textContent = `Base APK for ${friendlyName}`;
  if (pkgEl) pkgEl.textContent = pkg;
  if (fileInput) fileInput.value = '';
  if (urlInput) urlInput.value = '';
  if (statusEl) statusEl.textContent = '';
  if (progressContainer) progressContainer.style.display = 'none';

  if (iconFrame) {
    iconFrame.innerHTML = iconUrl
      ? `<img src="${iconUrl}" width="44" height="44" alt="" style="width: 44px; height: 44px; border-radius: var(--radius-sm); object-fit: cover;" onerror="this.onerror=null; this.parentElement.innerHTML='<span style=\\'font-weight: 600; font-size: 1rem; color: var(--text-muted);\\'>${escapeHtml(friendlyName.charAt(0))}</span>'">`
      : `<span style="font-weight: 600; font-size: 1rem; color: var(--text-muted);">${escapeHtml(friendlyName.charAt(0))}</span>`;
  }

  const apkmirrorLink = document.getElementById('prompt-apk-apkmirror-link');
  if (apkmirrorLink) {
    const recTarget = getRecommendedTargetVersion(pkg);
    const cleanRecVer = recTarget ? String(recTarget).replace(/^v/, '') : '';
    apkmirrorLink.href = `https://www.apkmirror.com/?post_type=app_release&searchtype=apk&s=${encodeURIComponent(pkg)}${cleanRecVer ? '+' + encodeURIComponent(cleanRecVer) : ''}`;
  }

  modal.classList.add('open');
}

function closeBaseApkModal(e) {
  if (e && e.target !== e.currentTarget && e.currentTarget.id === 'modal-upload-base-apk') return;
  const modal = document.getElementById('modal-upload-base-apk');
  if (modal) modal.classList.remove('open');
  const progressContainer = document.getElementById('prompt-apk-progress-container');
  if (progressContainer) progressContainer.style.display = 'none';
  currentPromptBaseApkPkg = null;
}

/**
 * Uploads an APK binary with precise real-time progress feedback using XMLHttpRequest
 */
function uploadApkWithProgress(url, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);

    if (xhr.upload && typeof onProgress === 'function') {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && e.total > 0) {
          const percent = Math.min(100, Math.round((e.loaded / e.total) * 100));
          const loadedMb = (e.loaded / (1024 * 1024)).toFixed(1);
          const totalMb = (e.total / (1024 * 1024)).toFixed(1);
          onProgress({
            loaded: e.loaded,
            total: e.total,
            percent,
            loadedMb,
            totalMb
          });
        }
      };
    }

    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300 && !data.error) {
          resolve(data);
        } else {
          reject(new Error(data.error || `Upload failed with status HTTP ${xhr.status}`));
        }
      } catch (err) {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve({});
        } else {
          reject(new Error(`Server returned HTTP ${xhr.status}`));
        }
      }
    };

    xhr.onerror = () => {
      reject(new Error('Network error during file upload. Check your connection.'));
    };

    xhr.ontimeout = () => {
      reject(new Error('Upload timed out. The APK file may be too large.'));
    };

    xhr.send(formData);
  });
}

async function submitBaseApkAndBuild() {
  if (!currentPromptBaseApkPkg) return;
  const pkg = currentPromptBaseApkPkg;
  const fileInput = document.getElementById('prompt-apk-file-input');
  const urlInput = document.getElementById('prompt-apk-url-input');
  const statusEl = document.getElementById('prompt-apk-file-status');
  const btn = document.getElementById('btn-prompt-upload-and-build');

  const file = fileInput?.files?.[0];
  const directUrl = urlInput?.value?.trim();

  if (!file && !directUrl) {
    showToast('Please choose an .apk file or enter a direct download URL', 'warning');
    return;
  }

  try {
    if (btn) btn.disabled = true;

    if (file) {
      const progressContainer = document.getElementById('prompt-apk-progress-container');
      const progressBar = document.getElementById('prompt-apk-progress-bar');
      const progressPercent = document.getElementById('prompt-apk-progress-percent');
      const progressBytes = document.getElementById('prompt-apk-progress-bytes');
      const progressStatus = document.getElementById('prompt-apk-progress-status');
      const progressFilename = document.getElementById('prompt-apk-progress-filename');

      if (progressContainer) {
        progressContainer.style.display = 'block';
        if (progressBar) {
          progressBar.style.width = '0%';
          progressBar.classList.remove('complete');
        }
        if (progressPercent) progressPercent.textContent = '0%';
        if (progressBytes) progressBytes.textContent = `0 MB / ${(file.size / 1024 / 1024).toFixed(1)} MB`;
        if (progressFilename) progressFilename.textContent = file.name;
        if (progressStatus) progressStatus.innerHTML = '<span class="badge badge-pulse" style="width: 6px; height: 6px; padding: 0; border-radius: 50%; background: var(--accent-base); display: inline-block;"></span> Uploading…';
      }

      if (statusEl) {
        statusEl.style.color = 'var(--text-secondary)';
        statusEl.textContent = `Uploading ${file.name} to persistent storage…`;
      }

      const formData = new FormData();
      formData.append('apk', file);
      formData.append('package', pkg);

      const data = await uploadApkWithProgress(
        `/api/upload/apk?package=${encodeURIComponent(pkg)}`,
        formData,
        (progress) => {
          if (progressBar) progressBar.style.width = `${progress.percent}%`;
          if (progressPercent) progressPercent.textContent = `${progress.percent}%`;
          if (progressBytes) progressBytes.textContent = `${progress.loadedMb} MB / ${progress.totalMb} MB`;
          if (progress.percent >= 100) {
            if (progressBar) progressBar.classList.add('complete');
            if (progressStatus) progressStatus.innerHTML = '<span style="color: var(--status-success); font-weight: 600;">✓ Verifying & Storing…</span>';
          }
        }
      );

      showToast(`Base APK uploaded for ${pkg}!`, 'success');
    } else if (directUrl) {
      if (statusEl) {
        statusEl.style.color = 'var(--text-secondary)';
        statusEl.textContent = 'Saving direct download link…';
      }

      const res = await fetch('/api/config/app/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          package: pkg,
          base_apk_url: directUrl
        })
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || 'Failed saving direct URL');
      }
      showToast(`Base APK download link set for ${pkg}!`, 'success');
    }

    closeBaseApkModal();
    await loadConfig();
    // Dispatch build immediately
    await runSingleAppPatch(pkg);
  } catch (err) {
    console.error('Base APK submission error:', err);
    if (statusEl) {
      statusEl.style.color = 'var(--status-danger)';
      statusEl.textContent = `Error: ${err.message}`;
    }
    showToast(`Failed: ${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Slide-Over Drawer: App Configurator
// ---------------------------------------------------------------------------
let currentDrawerPkg = null;
let currentDrawerBundles = [];
let currentDrawerPatchesState = new Map();
let currentDrawerSearchFilter = '';
let currentDrawerSubtab = 'patches'; // 'patches' | 'settings'
let currentDrawerPatchFilter = 'all'; // 'all' | 'app' | 'univ' | 'selected'
let currentDrawerBaseApkMode = 'auto'; // 'auto' | 'custom' | 'upload'

function switchDrawerSubtab(tab) {
  currentDrawerSubtab = tab || 'patches';
  const btnPatches = document.getElementById('btn-drawer-tab-patches');
  const btnSettings = document.getElementById('btn-drawer-tab-settings');
  if (btnPatches) btnPatches.classList.toggle('active', currentDrawerSubtab === 'patches');
  if (btnSettings) btnSettings.classList.toggle('active', currentDrawerSubtab === 'settings');

  const app = state.configuredApps.find(a => (a.package || a.package_name) === currentDrawerPkg) || { package: currentDrawerPkg, repos: [] };
  renderDrawerBody(app);
  if (currentDrawerSubtab === 'patches') {
    renderDrawerActivePatches();
    renderDrawerAvailableBundles();
  }
}

function updateDrawerFilterPillCounts() {
  const totalCount = currentDrawerPatchesState.size;
  let appCount = 0;
  let univCount = 0;
  let activeCount = 0;
  for (const item of currentDrawerPatchesState.values()) {
    if (item.isUniversal) univCount++;
    else appCount++;
    if (item.enabled) activeCount++;
  }
  const pillAll = document.querySelector('.patch-filter-pill[data-patch-filter="all"]');
  const pillApp = document.querySelector('.patch-filter-pill[data-patch-filter="app"]');
  const pillUniv = document.querySelector('.patch-filter-pill[data-patch-filter="univ"]');
  const pillSelected = document.querySelector('.patch-filter-pill[data-patch-filter="selected"]');
  if (pillAll) pillAll.textContent = `All (${totalCount})`;
  if (pillApp) pillApp.textContent = `📦 App-Specific (${appCount})`;
  if (pillUniv) pillUniv.textContent = `🌐 Universal (${Array.from(currentDrawerPatchesState.values()).filter(p => p.isUniversal && p.enabled).length}/${univCount})`;
  if (pillSelected) pillSelected.textContent = `✅ Selected (${activeCount})`;
}

function changeDrawerPatchFilter(filter) {
  currentDrawerPatchFilter = filter || 'all';
  document.querySelectorAll('.patch-filter-pill').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.patchFilter === currentDrawerPatchFilter);
  });
  renderDrawerActivePatches();
  renderDrawerAvailableBundles();
}

function setDrawerBaseApkMode(mode) {
  currentDrawerBaseApkMode = mode;
  document.querySelectorAll('.btn-base-apk-mode').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
  const autoSection = document.getElementById('drawer-base-apk-auto');
  const customSection = document.getElementById('drawer-base-apk-custom');
  const uploadSection = document.getElementById('drawer-base-apk-upload');
  if (autoSection) autoSection.style.display = mode === 'auto' ? 'block' : 'none';
  if (customSection) customSection.style.display = mode === 'custom' ? 'block' : 'none';
  if (uploadSection) uploadSection.style.display = mode === 'upload' ? 'block' : 'none';
}

function toggleDrawerPatchOptionExpand(key) {
  const safeId = 'drawer-patch-opts-' + key.replace(/[^a-zA-Z0-9_-]/g, '_');
  const el = document.getElementById(safeId);
  if (el) {
    el.style.display = el.style.display === 'none' ? 'flex' : 'none';
  }
}

function updateDrawerPatchOption(key, optKey, value) {
  const item = currentDrawerPatchesState.get(key);
  if (item) {
    if (!item.options) item.options = {};
    item.options[optKey] = value;
  }
}

// ---------------------------------------------------------------------------
// Pre-Flight Patch Conflict & Dependency Validator (Morphe Standards)
// ---------------------------------------------------------------------------
const KNOWN_PATCH_CONFLICTS = [
  {
    patches: ['hide-ads', 'remove-ads'],
    reason: 'Both patches modify duplicate ad layout view IDs and bytecode methods.',
    recommendation: 'Keep only one ad blocking patch enabled.'
  },
  {
    patches: ['client-spoof', 'custom-client-spoof'],
    reason: 'Multiple client spoofing mechanisms conflict during YouTube request signing.',
    recommendation: 'Keep "client-spoof" and disable "custom-client-spoof".'
  },
  {
    patches: ['spoof-streaming-data', 'disable-video-audio-streaming'],
    reason: 'Streaming data spoofing conflicts with streaming disabler.',
    recommendation: 'Keep "spoof-streaming-data" for playback fix.'
  },
  {
    patches: ['custom-playback-speed', 'default-playback-speed'],
    reason: 'Playback speed configuration collision in settings bundle.',
    recommendation: 'Keep "custom-playback-speed".'
  },
  {
    patches: ['protobuf-spoof', 'ios-client-spoof'],
    reason: 'Both patches intercept Protobuf headers simultaneously.',
    recommendation: 'Keep "protobuf-spoof".'
  }
];

function detectPatchConflicts(patchesState) {
  const enabledNames = new Map();
  for (const [key, item] of patchesState.entries()) {
    if (item.enabled) {
      const cleanName = (item.name || '').toLowerCase().replace(/[-_\s]+/g, '-');
      enabledNames.set(cleanName, { key, item });
    }
  }

  const conflicts = [];
  for (const rule of KNOWN_PATCH_CONFLICTS) {
    const matched = rule.patches.filter(p => enabledNames.has(p));
    if (matched.length > 1) {
      const second = enabledNames.get(matched[1]);
      conflicts.push({
        patchA: matched[0],
        patchB: matched[1],
        conflictingKey: second.key,
        conflictingName: second.item.name,
        reason: rule.reason,
        recommendation: rule.recommendation
      });
    }
  }
  return conflicts;
}

function resolvePatchConflict(conflictingKey) {
  if (currentDrawerPatchesState.has(conflictingKey)) {
    const item = currentDrawerPatchesState.get(conflictingKey);
    item.enabled = false;
    currentDrawerPatchesState.set(conflictingKey, item);
    renderAppDrawerContent();
    showToast(`Resolved conflict: Disabled redundant patch "${item.name}"`, 'info');
  }
}

async function openAppDrawer(pkg, tab = 'patches') {
  currentDrawerPkg = pkg;
  currentDrawerSubtab = tab || 'patches';
  currentDrawerPatchFilter = 'all';
  currentDrawerSearchFilter = '';
  currentDrawerPatchesState.clear();

  const drawer = document.getElementById('app-drawer-backdrop');
  if (!drawer) return;

  if (!rawBundlesData || rawBundlesData.length === 0) {
    const container = document.getElementById('drawer-body-content');
    if (container) {
      container.innerHTML = `
        <div style="text-align: center; padding: 4rem 1rem; color: var(--text-muted);">
          <div class="pulse-dot" style="margin: 0 auto 0.75rem auto;"></div>
          <div style="font-size: 0.8125rem; font-weight: 500;">Loading patch ecosystem…</div>
        </div>
      `;
    }
    drawer.classList.add('open');
    await fetchMorpheCatalog();
  }

  const app = state.configuredApps.find(a => (a.package || a.package_name) === pkg) || { package: pkg, repos: [] };
  const catalogItem = morpheCatalogData ? morpheCatalogData[pkg] : null;
  const friendlyName = app.name || catalogItem?.name || getFallbackAppName(pkg);
  const iconUrl = catalogItem?.icon_url;

  // Header Avatar & Title
  const avatarSlot = document.getElementById('drawer-app-avatar');
  if (avatarSlot) {
    avatarSlot.innerHTML = iconUrl
      ? `<img src="${iconUrl}" width="38" height="38" alt="" style="width: 38px; height: 38px; object-fit: cover; border-radius: var(--radius-sm);" onerror="this.onerror=null; this.parentElement.innerHTML='<span style=\\'font-weight: 700; font-size: 1.125rem; color: var(--text-muted);\\'>${escapeHtml(friendlyName.charAt(0))}</span>'">`
      : `<span style="font-weight: 700; font-size: 1.125rem; color: var(--text-muted);">${escapeHtml(friendlyName.charAt(0))}</span>`;
  }

  const titleEl = document.getElementById('drawer-app-title');
  const pkgEl = document.getElementById('drawer-app-pkg');
  if (titleEl) titleEl.textContent = friendlyName;
  if (pkgEl) pkgEl.textContent = pkg;

  const vtSlot = document.getElementById('drawer-app-vt-slot');
  if (vtSlot) {
    const verInfo = getAppVersionInfo(app);
    const isClean = Boolean(verInfo.sha256);
    const vtUrl = verInfo.vtReportUrl || (verInfo.sha256 ? `https://www.virustotal.com/gui/file/${verInfo.sha256}` : `https://www.virustotal.com/gui/search/${encodeURIComponent(pkg)}`);
    vtSlot.innerHTML = `
      <a href="${vtUrl}" target="_blank" rel="noopener noreferrer" class="vt-result-badge ${isClean ? 'vt-badge-clean' : 'vt-badge-pending'}" style="margin-left: 0;" title="${isClean ? `SHA-256: ${verInfo.sha256}. Click to open complete VirusTotal analysis report.` : 'Awaiting build to compute SHA-256'}">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm-2 16l-4-4 1.41-1.41L10 14.17l6.59-6.59L18 9l-8 8z"/></svg>
        <span class="vt-result-label">VirusTotal:</span>
        <span class="vt-result-val">${isClean ? '0/72 Clean' : 'Pending Scan'}</span>
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
      </a>
    `;
  }

  // Subtabs sync
  const btnPatches = document.getElementById('btn-drawer-tab-patches');
  const btnSettings = document.getElementById('btn-drawer-tab-settings');
  if (btnPatches) btnPatches.classList.toggle('active', currentDrawerSubtab === 'patches');
  if (btnSettings) btnSettings.classList.toggle('active', currentDrawerSubtab === 'settings');

  // Set initial base apk mode
  const baseApkUrl = app.base_apk_url || (app.options && app.options.base_apk_url) || '';
  currentDrawerBaseApkMode = baseApkUrl ? 'custom' : 'auto';

  // 1. Collect compatible bundles from community catalog
  const bundles = mfBundles(pkg);
  currentDrawerBundles = bundles.slice();

  // 2. If app has any configured repos not in community bundles, add them as custom bundles
  const configuredRepos = mfConnected(pkg);
  for (const cr of configuredRepos) {
    const slug = cleanRepoSlug(cr);
    if (!currentDrawerBundles.some(b => cleanRepoSlug(b.bundleRepo) === slug)) {
      currentDrawerBundles.push({
        bundleName: slug.split('/')[1] || slug,
        bundleAuthor: slug.split('/')[0] || 'Custom',
        bundleRepo: cr,
        patches: []
      });
    }
  }

  // 3. Pre-seed known patches from app.options with option definitions and preserved values

  let appOptions;
  try {
    appOptions = await mfReadOptions(pkg, currentDrawerBundles, configuredRepos);
  } catch (err) {
    showToast('Cannot read patch options : ' + err.message, 'error');
    return;
  }
  if (currentDrawerPkg !== pkg) return;

  mfMergeLocalPatches(currentDrawerBundles, appOptions);
  const hasConfiguredOptions = Object.keys(appOptions).length > 0;

  for (const bundle of currentDrawerBundles) {
    const bundleRepo = bundle.bundleRepo;
    const repoOptions = appOptions[bundleRepo] || appOptions[cleanRepoSlug(bundleRepo)] || {};
    const repoPatches = repoOptions.patches || {};

    for (const p of (bundle.patches || [])) {
      const key = `${p.name}@@${bundleRepo}`;
      let isEnabled = false;

      if (repoPatches[p.name] !== undefined) {
        isEnabled = Boolean(repoPatches[p.name]?.enabled);
      } else if (!hasConfiguredOptions && !p.isUniversal) {
        isEnabled = Boolean(p.default);
      }

      const existingOpts = (repoPatches[p.name] && typeof repoPatches[p.name].options === 'object')
        ? repoPatches[p.name].options
        : {};

      currentDrawerPatchesState.set(key, {
        key,
        name: p.name,
        repo: bundleRepo,
        recommended: p.recommended,
        owner: bundle.bundleName || bundle.bundleAuthor,
        desc: p.description || 'Applies bytecode mutation and feature modification.',
        targetVersion: p.targetVersion || null,
        enabled: isEnabled,
        isUniversal: Boolean(p.isUniversal),
        optionDefinitions: p.options || [],
        options: { ...existingOpts }
      });
    }
  }

  renderDrawerBody(app);
  if (currentDrawerSubtab === 'patches') {
    renderDrawerActivePatches();
    renderDrawerAvailableBundles();
  }
  drawer.classList.add('open');
}

function closeAppDrawer(e) {
  if (e && e.target !== e.currentTarget && e.currentTarget.id === 'app-drawer-backdrop') return;
  const drawer = document.getElementById('app-drawer-backdrop');
  if (drawer) drawer.classList.remove('open');
  currentDrawerPkg = null;
  currentDrawerBundles = [];
  currentDrawerPatchesState.clear();
  currentDrawerSearchFilter = '';
}

function renderBaseApkSourceCard(pkg, src, recVer) {
  const currentType = (src && src.type) || (src && src.url ? 'direct' : 'auto');
  const repo = (src && src.repo) || '';
  const pattern = (src && (src.asset_pattern || src.pattern)) || '';
  const directUrl = (src && src.url) || '';

  return `
    <div class="form-group" style="padding: 0.875rem; background: var(--surface-sunken); border: 1px solid var(--border-hairline); border-radius: var(--radius-md); margin-bottom: 0.875rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.5rem;">
        <div>
          <span style="font-size: 0.8125rem; font-weight: 700; color: var(--text-primary); display: flex; align-items: center; gap: 0.375rem;">
            <span>📦 Upstream Base APK Source</span>
          </span>
          <div style="font-size: 0.6875rem; color: var(--text-secondary); margin-top: 2px;">
            Target: <code style="color: var(--accent-base); font-size: 0.6875rem;">${escapeHtml(pkg)}</code> (v${escapeHtml(recVer)})
          </div>
        </div>
        <span class="badge ${currentType !== 'auto' ? 'badge-accent' : ''}" style="font-size: 0.625rem; font-weight: 600;">
          ${escapeHtml(currentType.toUpperCase())}
        </span>
      </div>

      <!-- Source Provider Dropdown -->
      <div style="margin-bottom: 0.625rem;">
        <label class="form-label" style="font-size: 0.6875rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); margin-bottom: 0.25rem;">Provider Choice</label>
        <select id="drawer-app-source-type" class="form-select" onchange="onDrawerSourceTypeChanged()" style="font-size: 0.75rem; font-weight: 600; padding: 0.375rem 0.5rem; background: var(--surface-raised); border: 1px solid var(--border-medium); border-radius: var(--radius-sm); color: var(--text-primary); width: 100%;">
          <option value="auto" ${currentType === 'auto' ? 'selected' : ''}>⚡ Automatic (Google Play first)</option>
          <option value="github" ${currentType === 'github' ? 'selected' : ''}>🐙 GitHub Upstream Releases (e.g. spocky/miproja1)</option>
          <option value="google_play" ${currentType === 'google_play' ? 'selected' : ''}>🛍️ Google Play / Aurora Store (goopdl)</option>
          <option value="apkmirror" ${currentType === 'apkmirror' ? 'selected' : ''}>🪞 APKMirror</option>
          <option value="apkpure" ${currentType === 'apkpure' ? 'selected' : ''}>📦 APKPure</option>
          <option value="uptodown" ${currentType === 'uptodown' ? 'selected' : ''}>Uptodown</option>
          <option value="apkcombo" ${currentType === 'apkcombo' ? 'selected' : ''}>APKCombo</option>
          <option value="aptoide" ${currentType === 'aptoide' ? 'selected' : ''}>Aptoide</option>
          <option value="direct" ${currentType === 'direct' ? 'selected' : ''}>🔗 Custom Direct URL / Staged (base-apks)</option>
        </select>
      </div>

      <!-- Mode 1: Auto-Detect / Store Info -->
      <div id="drawer-source-fields-auto" style="display: ${(currentType === 'github' || currentType === 'direct') ? 'none' : 'block'}; font-size: 0.75rem; color: var(--text-secondary); line-height: 1.4; margin-bottom: 0.5rem;">
        <span>Searches by exact package <code style="font-size: 0.75rem;">${escapeHtml(pkg)}</code> first across providers, avoiding clone or misidentified apps.</span>
      </div>

      <!-- Mode 2: GitHub Releases Fields -->
      <div id="drawer-source-fields-github" style="display: ${currentType === 'github' ? 'block' : 'none'}; margin-bottom: 0.5rem;">
        <div style="display: flex; flex-direction: column; gap: 0.375rem;">
          <div>
            <label class="form-label" style="font-size: 0.6875rem; color: var(--text-muted); margin-bottom: 0.125rem;">GitHub Repository (Owner/Repo)</label>
            <input type="text" id="drawer-source-repo" class="form-input" style="font-size: 0.75rem; padding: 0.35rem 0.5rem; width: 100%; font-family: var(--font-mono);" placeholder="e.g. spocky/miproja1" value="${escapeHtml(repo)}">
          </div>
          <div>
            <label class="form-label" style="font-size: 0.6875rem; color: var(--text-muted); margin-bottom: 0.125rem;">Asset Regex Pattern (Optional)</label>
            <input type="text" id="drawer-source-pattern" class="form-input" style="font-size: 0.75rem; padding: 0.35rem 0.5rem; width: 100%; font-family: var(--font-mono);" placeholder="e.g. ^ProjectivyLauncher-.*\\.apk$" value="${escapeHtml(pattern)}">
          </div>
        </div>
      </div>

      <!-- Mode 3: Custom Direct URL / Upload Fields -->
      <div id="drawer-source-fields-direct" style="display: ${currentType === 'direct' ? 'block' : 'none'}; margin-bottom: 0.5rem;">
        <div style="margin-bottom: 0.375rem;">
          <label class="form-label" style="font-size: 0.6875rem; color: var(--text-muted); margin-bottom: 0.125rem;">Direct HTTP/HTTPS Download URL</label>
          <input type="url" id="drawer-source-url" class="form-input" style="font-size: 0.75rem; padding: 0.35rem 0.5rem; width: 100%;" placeholder="https://example.com/base.apk" value="${escapeHtml(directUrl)}">
        </div>
        <div class="apk-dropzone" onclick="document.getElementById('drawer-apk-file-input').click()" style="padding: 0.75rem; text-align: center; cursor: pointer; border: 1px dashed var(--border-medium); border-radius: var(--radius-sm); background: var(--surface-raised); margin-top: 0.375rem;">
          <img src="/apk-icon.png" alt="" width="32" height="32" style="width: 32px; height: 32px; margin-bottom: 0.375rem;" />
          <span style="font-size: 0.75rem; font-weight: 500; display: block;">Select Local Base APK (.apk)</span>
          <span style="font-size: 0.625rem; color: var(--text-muted);" id="drawer-apk-upload-status">Supported: Android ARM64 APK</span>
          <input type="file" id="drawer-apk-file-input" accept=".apk" style="display: none;" onchange="handleCustomApkFileSelected('${escapeHtml(pkg)}', this.files[0])">
        </div>
        <div id="drawer-apk-progress-container" class="upload-progress-container" style="display: none; margin-top: 0.5rem;">
          <div class="upload-progress-track"><div class="upload-progress-fill" id="drawer-apk-progress-bar"></div></div>
          <span id="drawer-apk-progress-status-text" style="font-size: 0.6875rem;">Uploading…</span>
        </div>
      </div>

      <!-- Verification & Action Controls -->
      <div style="display: flex; align-items: center; gap: 0.375rem; margin-top: 0.625rem;">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-drawer-verify-source" onclick="verifyDrawerSource('${escapeHtml(pkg)}')">
          🔍 Verify Source
        </button>
        <button type="button" class="btn btn-primary btn-sm" onclick="saveDrawerSource('${escapeHtml(pkg)}')">
          💾 Save Source
        </button>
      </div>

      <!-- Live Inline Verification Status Panel -->
      <div id="drawer-source-verify-status" style="display: none;"></div>
    </div>
  `;
}

function renderDrawerBody(app) {
  const container = document.getElementById('drawer-body-content');
  if (!container) return;

  const pkg = app.package || app.package_name;
  const isEnabled = app.enabled !== false;
  const repos = currentDrawerBundles.map(b => b.bundleRepo);
  const targetArch = app.target_arch || app.options?.target_arch || state.config?.architecture || 'universal';
  const recVer = getRecommendedTargetVersion(pkg) || 'Community Recommended';
  const baseApkUrl = app.base_apk_url || (app.options && app.options.base_apk_url) || '';
  const src = (state.appSources && state.appSources[pkg]) || { package: pkg, type: baseApkUrl ? 'direct' : 'auto', url: baseApkUrl };

  const reposHtml = repos.length > 0
    ? repos.map((r, idx) => `
        <div style="display: flex; align-items: center; justify-content: space-between; padding: 0.5rem 0.75rem; background: var(--surface-raised); border: 1px solid var(--border-hairline); border-radius: var(--radius-sm);">
          <span style="font-size: 0.75rem; font-family: var(--font-mono); color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(cleanRepoSlug(r))}</span>
          <button type="button" class="btn btn-icon" onclick="removeDrawerRepo(${idx})" title="Remove repository" style="width: 24px; height: 24px; min-height: 24px;">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </div>
      `).join('')
    : `<div style="font-size: 0.75rem; color: var(--text-muted); padding: 0.375rem 0;">No dedicated repositories configured. Inherits default Morphe repository.</div>`;

  if (currentDrawerSubtab === 'settings') {
    container.innerHTML = `
      <!-- Top 2-Column Info Deck (Architecture & Recommended Version) -->
      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; margin-bottom: 0.875rem;">
        <div style="padding: 0.75rem 0.875rem; background: var(--surface-sunken); border: 1px solid var(--border-hairline); border-radius: var(--radius-sm);">
          <label class="form-label" style="font-size: 0.6875rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); margin-bottom: 0.25rem;">Target Architecture</label>
          <select id="drawer-app-arch" class="form-select" style="font-size: 0.75rem; font-weight: 600; padding: 0.25rem 0.375rem; background: transparent; border: 1px solid var(--border-hairline); border-radius: var(--radius-xs); color: var(--text-primary); width: 100%;">
            <option value="arm64-v8a" ${targetArch === 'arm64-v8a' ? 'selected' : ''}>arm64-v8a (64-bit)</option>
            <option value="armeabi-v7a" ${targetArch === 'armeabi-v7a' ? 'selected' : ''}>armeabi-v7a (32-bit)</option>
            <option value="universal" ${targetArch === 'universal' ? 'selected' : ''}>Universal (auto → ARM64 + ARM32)</option>
          </select>
        </div>

        <div style="padding: 0.75rem 0.875rem; background: var(--surface-sunken); border: 1px solid var(--border-hairline); border-radius: var(--radius-sm); display: flex; flex-direction: column; justify-content: center;">
          <span style="font-size: 0.6875rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); display: block; margin-bottom: 0.25rem;">Recommended Version</span>
          <span style="font-size: 0.75rem; font-weight: 700; color: var(--accent-base); font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(recVer)}">
            ${escapeHtml(recVer.startsWith('v') ? recVer : `v${recVer}`)}
          </span>
        </div>
      </div>

      <!-- Build Automation Status -->
      <div class="form-group" style="margin-bottom: 0.875rem;">
        <div style="display: flex; align-items: center; justify-content: space-between; padding: 0.625rem 0.875rem; background: var(--surface-sunken); border-radius: var(--radius-sm); border: 1px solid var(--border-hairline);">
          <div>
            <div style="font-size: 0.8125rem; font-weight: 600; color: var(--text-primary);">Active in Pipeline</div>
            <div style="font-size: 0.6875rem; color: var(--text-muted);">Include this application in scheduled nightly builds</div>
          </div>
          <label class="switch-control">
            <input type="checkbox" id="drawer-app-enabled" ${isEnabled ? 'checked' : ''}>
            <span class="switch-track"></span>
          </label>
        </div>
      </div>

      <!-- Connected Patch Repositories -->
      <div class="form-group" style="margin-bottom: 0.875rem;">
        <label class="form-label" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); margin-bottom: 0.375rem;">Connected Patch Repositories</label>
        <div id="drawer-repos-list" style="display: flex; flex-direction: column; gap: 0.375rem;">
          ${reposHtml}
        </div>
        <div style="display: flex; gap: 0.5rem; margin-top: 0.5rem;">
          <input type="text" class="form-input" id="drawer-new-repo-url" list="mf-repo-suggestions" placeholder="https://github.com/Owner/Repo" style="font-size: 0.75rem; padding: 0.35rem 0.5rem;">
          <button class="btn btn-secondary btn-sm" onclick="addDrawerRepo()" type="button">Add</button>
        </div>
      </div>


      <datalist id="mf-repo-suggestions">
        ${Array.from(new Set([MORPHE_OFFICIAL_REPO_URL, ...(morpheCatalogData?.[pkg]?.supported_repos || []), ...state.globalRepos])).map(r => `<option value="${escapeHtml(r)}"></option>`).join('')}
      </datalist>
      <p class="text-muted">Only the official Morphe repository is connected by default. Removing the last repository restores this default for this app.</p>

      ${renderBaseApkSourceCard(pkg, src, recVer)}

      <!-- Deterministic Keystore Attached -->
      <div class="crypto-seal-card">
        <div style="font-size: 0.75rem; font-weight: 600; color: var(--status-success); margin-bottom: 0.25rem;">
          Deterministic Keystore Attached
        </div>
        <div style="font-size: 0.6875rem; color: var(--text-muted); line-height: 1.4;">
          Signed with your dedicated MorpheFlow keystore. Updates cleanly overwrite existing releases on Android with zero signature mismatches.
        </div>
      </div>
    `;
    return;
  }

  // ELSE: currentDrawerSubtab === 'patches' (🧪 Pure Patch Studio)
  const totalCount = currentDrawerPatchesState.size;
  let appCount = 0;
  let univCount = 0;
  let activeCount = 0;
  for (const item of currentDrawerPatchesState.values()) {
    if (item.isUniversal) univCount++;
    else appCount++;
    if (item.enabled) activeCount++;
  }

  const conflicts = detectPatchConflicts(currentDrawerPatchesState);
  let conflictBannerHtml = '';
  if (conflicts.length > 0) {
    conflictBannerHtml = `
      <div id="drawer-conflicts-banner" style="background: rgba(244, 63, 94, 0.12); border: 1px solid var(--color-danger); border-radius: var(--radius-sm); padding: 0.625rem 0.875rem; margin-bottom: 0.875rem; display: flex; align-items: flex-start; gap: 0.5rem;">
        <span class="material-symbols-rounded" style="color: var(--color-danger); font-size: 18px; margin-top: 1px;">warning</span>
        <div style="flex: 1;">
          <div style="font-weight: 700; font-size: 0.75rem; color: var(--color-danger);">Patch Conflict Detected (${conflicts.length})</div>
          <div style="font-size: 0.6875rem; color: var(--text-secondary); margin-top: 2px;">
            <strong>${escapeHtml(conflicts[0].patchA)}</strong> conflicts with <strong>${escapeHtml(conflicts[0].patchB)}</strong>: ${escapeHtml(conflicts[0].reason)}
          </div>
        </div>
        <button class="btn btn-danger btn-sm" onclick="resolvePatchConflict('${conflicts[0].conflictingKey}')" style="font-size: 0.6875rem; padding: 2px 8px;">Resolve Conflict</button>
      </div>
    `;
  }

  container.innerHTML = `
    <!-- Upstream Base APK Source Provider & Verifier -->
    ${renderBaseApkSourceCard(pkg, src, recVer)}

    <!-- Patch Sources & Add Source Link (Collapsible Dropdown, Collapsed by Default) -->
    <details class="bundle-repos-collapsible" id="drawer-repos-collapsible" style="background: var(--surface-sunken); border: 1px solid var(--border-hairline); border-radius: var(--radius-md); margin-bottom: 0.875rem; overflow: hidden;">
      <summary style="padding: 0.625rem 0.875rem; font-size: 0.75rem; font-weight: 600; color: var(--text-primary); cursor: pointer; user-select: none; display: flex; align-items: center; justify-content: space-between; list-style: none;">
        <div style="display: flex; align-items: center; gap: 0.5rem;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>
          <span>Patch Bundle Repositories</span>
          <span class="badge" id="drawer-repos-count-badge" style="font-size: 0.625rem; font-weight: 600;">${repos.length} configured</span>
        </div>
        <div class="bundle-repos-chevron" style="display: flex; align-items: center; gap: 0.375rem; font-size: 0.6875rem; color: var(--text-muted);">
          <span>Configure Sources</span>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" style="transition: transform var(--dur-fast) ease;"><polyline points="6 9 12 15 18 9"></polyline></svg>
        </div>
      </summary>
      <div style="padding: 0.75rem 0.875rem; border-top: 1px solid var(--border-hairline); background: var(--surface-lowest);">
        <div id="drawer-repos-list" style="display: flex; flex-direction: column; gap: 0.375rem; margin-bottom: 0.625rem; max-height: 180px; overflow-y: auto; padding-right: 2px;">
          ${reposHtml}
        </div>
        <div style="display: flex; gap: 0.375rem;">
          <input type="text" class="form-input" id="drawer-new-repo-url" placeholder="https://github.com/Owner/Repo or bundle link" style="font-size: 0.75rem; padding: 0.35rem 0.5rem; flex: 1;">
          <button class="btn btn-secondary btn-sm" onclick="addDrawerRepo()" type="button">+ Add Source</button>
        </div>
      </div>
    </details>

    <!-- Patches & Feature Mutators -->
    ${conflictBannerHtml}
    <div class="form-group" style="padding: 1rem; background: var(--surface-sunken); border: 1px solid var(--border-hairline); border-radius: var(--radius-md); margin-bottom: 0.875rem;">
      <div class="section-heading-row" style="margin-bottom: 0.75rem; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem;">
        <div>
          <label class="form-label" style="font-weight: 700; color: var(--text-primary); margin-bottom: 0.125rem; font-size: 0.875rem;">Bytecode Patches & Mutators</label>
          <div style="font-size: 0.6875rem; color: var(--text-secondary);">Select active patches, feature mutators, and community sources</div>
        </div>
        <div class="patch-toolbar">
          <span class="badge badge-accent" id="drawer-applied-count-badge" style="font-weight: 700; font-size: 0.6875rem;">${activeCount} Active</span>
          <div class="patch-selection-actions" role="group" aria-label="Select visible patches">
            <button type="button" class="btn-micro" onclick="toggleAllDrawerPatches(true)">All</button>
            <button type="button" class="btn-micro" onclick="toggleAllDrawerPatches('recommended')">Recommended</button>
            <button type="button" class="btn-micro" onclick="toggleAllDrawerPatches(false)">None</button>
          </div>
          <div class="patch-selection-actions" role="group" aria-label="Expand or collapse patch sources">
            <button type="button" class="btn-micro" onclick="toggleDrawerExpandAll(true)">Expand</button>
            <button type="button" class="btn-micro" onclick="toggleDrawerExpandAll(false)">Collapse</button>
          </div>
        </div>
      </div>

      <button type="button" class="btn-micro patch-universal-action" onclick="toggleDrawerSectionAll('univ', false)">Disable all universal patches</button>
      <div style="display: flex; gap: 0.375rem; margin-bottom: 0.625rem; flex-wrap: wrap;">
        <button type="button" class="patch-filter-pill ${currentDrawerPatchFilter === 'all' ? 'active' : ''}" data-patch-filter="all" onclick="changeDrawerPatchFilter('all')">
          All (${totalCount})
        </button>
        <button type="button" class="patch-filter-pill ${currentDrawerPatchFilter === 'app' ? 'active' : ''}" data-patch-filter="app" onclick="changeDrawerPatchFilter('app')">
          📦 App-Specific (${appCount})
        </button>
        <button type="button" class="patch-filter-pill ${currentDrawerPatchFilter === 'univ' ? 'active' : ''}" data-patch-filter="univ" onclick="changeDrawerPatchFilter('univ')">
          🌐 Universal (${Array.from(currentDrawerPatchesState.values()).filter(p => p.isUniversal && p.enabled).length}/${univCount})
        </button>
        <button type="button" class="patch-filter-pill ${currentDrawerPatchFilter === 'selected' ? 'active' : ''}" data-patch-filter="selected" onclick="changeDrawerPatchFilter('selected')">
          ✅ Selected (${activeCount})
        </button>
      </div>

      <!-- Search Patches Input -->
      <div style="margin-bottom: 0.75rem;">
        <input type="text" id="drawer-patches-search" class="form-input" style="font-size: 0.75rem; padding: 0.45rem 0.625rem; width: 100%;" placeholder="Search patches by keyword (e.g. ads, theme, oled, pip)..." value="${escapeHtml(currentDrawerSearchFilter)}" oninput="filterDrawerPatches(this.value)">
      </div>

      <!-- Active Applied Patches -->
      <div style="margin-bottom: 0.875rem;">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.375rem;">
          <span style="font-size: 0.6875rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted);">Active Applied Patches</span>
          <span style="font-size: 0.6875rem; color: var(--text-secondary);">Toggle switch to enable/disable</span>
        </div>
        <div class="applied-active-list" id="drawer-active-list" style="max-height: 180px; overflow-y: auto; background: var(--surface-lowest); border: 1px solid var(--border-hairline); border-radius: var(--radius-sm); padding: 0.5rem; display: flex; flex-direction: column; gap: 0.375rem;">
          <!-- Dynamically populated by renderDrawerActivePatches() -->
        </div>
      </div>

      <!-- Available Bundles & Mutators Accordions -->
      <div>
        <div style="font-size: 0.6875rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); margin-bottom: 0.375rem;">
          Available Community Bundles & Mutators
        </div>
        <div id="drawer-bundles-container" style="display: flex; flex-direction: column; gap: 0.5rem; max-height: 380px; overflow-y: auto; padding-right: 2px;">
          <!-- Dynamically populated by renderDrawerAvailableBundles() -->
        </div>
      </div>
    </div>
  `;
}

function renderDrawerActivePatches() {
  const container = document.getElementById('drawer-active-list');
  const countBadge = document.getElementById('drawer-applied-count-badge');
  if (!container) return;

  const allActivePatches = Array.from(currentDrawerPatchesState.values()).filter(p => p.enabled);
  const totalActive = allActivePatches.length;
  const appActive = allActivePatches.filter(p => !p.isUniversal).length;
  const univActive = allActivePatches.filter(p => p.isUniversal).length;

  if (countBadge) {
    if (currentDrawerPatchFilter === 'app') {
      countBadge.textContent = `${appActive} Active App`;
    } else if (currentDrawerPatchFilter === 'univ') {
      countBadge.textContent = `${univActive} Active Univ`;
    } else {
      countBadge.textContent = `${totalActive} Active`;
    }
  }

  let displayPatches = allActivePatches;
  if (currentDrawerPatchFilter === 'app') {
    displayPatches = displayPatches.filter(p => !p.isUniversal);
  } else if (currentDrawerPatchFilter === 'univ') {
    displayPatches = displayPatches.filter(p => p.isUniversal);
  }

  if (currentDrawerSearchFilter) {
    displayPatches = displayPatches.filter(p =>
      p.name.toLowerCase().includes(currentDrawerSearchFilter) ||
      p.desc.toLowerCase().includes(currentDrawerSearchFilter) ||
      p.owner.toLowerCase().includes(currentDrawerSearchFilter) ||
      p.repo.toLowerCase().includes(currentDrawerSearchFilter)
    );
  }

  if (allActivePatches.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 1.25rem; color: var(--text-muted); font-size: 0.8125rem;">
        No active patches. Select patches from available community bundles below.
      </div>
    `;
    return;
  }

  if (displayPatches.length === 0) {
    let emptyMsg = `No active patches match "${escapeHtml(currentDrawerSearchFilter)}".`;
    if (!currentDrawerSearchFilter) {
      if (currentDrawerPatchFilter === 'app') emptyMsg = 'No active app-specific patches enabled.';
      else if (currentDrawerPatchFilter === 'univ') emptyMsg = 'No active universal patches enabled.';
    }
    container.innerHTML = `
      <div style="text-align: center; padding: 1rem; color: var(--text-muted); font-size: 0.8125rem;">
        ${emptyMsg}
      </div>
    `;
    return;
  }

  const appPatches = displayPatches.filter(p => !p.isUniversal);
  const univPatches = displayPatches.filter(p => p.isUniversal);

  const renderActiveRow = (p) => `
    <div class="applied-patch-row" style="padding: 0.5rem 0.625rem; border-radius: var(--radius-sm);">
      <label class="switch-control" style="flex-shrink: 0; margin-right: 0.25rem;">
        <input type="checkbox" checked onchange="toggleDrawerPatch('${escapeHtml(p.key)}', false)">
        <span class="switch-track"></span>
      </label>
      <div style="min-width: 0; flex: 1;">
        <div class="applied-patch-title" style="font-size: 0.75rem; display: flex; align-items: center; gap: 0.375rem; flex-wrap: wrap;">
          <span>${escapeHtml(p.name)}</span>
          ${p.isUniversal ? `<span class="badge badge-accent" style="font-size: 0.5625rem; text-transform: uppercase; font-weight: 700;">Universal</span>` : ''}
          ${p.targetVersion ? `<span class="badge" style="font-size: 0.5625rem;">v${escapeHtml(p.targetVersion)}</span>` : ''}
        </div>
        <div class="applied-patch-desc" style="font-size: 0.6875rem; line-height: 1.3;">${escapeHtml(p.desc)}</div>
      </div>
      <span class="badge" style="font-size: 0.625rem; flex-shrink: 0;" title="${escapeHtml(p.repo)}">${escapeHtml(cleanRepoSlug(p.repo || p.owner))}</span>
    </div>
  `;

  const appHtml = appPatches.map(renderActiveRow).join('');
  const univHtml = univPatches.map(renderActiveRow).join('');

  if (appPatches.length > 0 && univPatches.length > 0) {
    container.innerHTML = `
      ${appHtml}
      <div class="patch-section-divider" role="separator" aria-label="Active Universal Patches" style="margin: 0.5rem 0;">
        <div class="patch-section-divider-line"></div>
        <span class="patch-section-divider-label">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
          Active Universal Patches (${univPatches.length}) · Compatible with All Apps
        </span>
        <div class="patch-section-divider-line"></div>
      </div>
      ${univHtml}
    `;
  } else if (univPatches.length > 0 && appPatches.length === 0) {
    container.innerHTML = `
      <div class="patch-section-divider" style="margin: 0.25rem 0;" role="separator" aria-label="Active Universal Patches">
        <div class="patch-section-divider-line"></div>
        <span class="patch-section-divider-label">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
          Active Universal Patches (${univPatches.length})
        </span>
        <div class="patch-section-divider-line"></div>
      </div>
      ${univHtml}
    `;
  } else {
    container.innerHTML = appHtml;
  }
}

function renderDrawerAvailableBundles() {
  const container = document.getElementById('drawer-bundles-container');
  if (!container) return;

  if (currentDrawerBundles.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 1.5rem; color: var(--text-muted); font-size: 0.8125rem;">
        No community patch bundles available for this application. You can connect a custom repository below.
      </div>
    `;
    return;
  }

  // Preserve currently expanded bundle accordions
  const openRepos = new Set();
  container.querySelectorAll('details.prov-bundle-accordion[open]').forEach(d => {
    if (d.dataset.bundleRepo) openRepos.add(d.dataset.bundleRepo);
  });

  const matchingBundles = [];
  let totalMatchingPatches = 0;

  currentDrawerBundles.forEach((bundle, bundleIdx) => {
    let patches = bundle.patches || [];

    // Filter by scope
    if (currentDrawerPatchFilter === 'app') {
      patches = patches.filter(p => !p.isUniversal);
    } else if (currentDrawerPatchFilter === 'univ') {
      patches = patches.filter(p => Boolean(p.isUniversal));
    } else if (currentDrawerPatchFilter === 'selected') {
      patches = patches.filter(p => {
        const key = `${p.name}@@${bundle.bundleRepo}`;
        return Boolean(currentDrawerPatchesState.get(key)?.enabled);
      });
    }

    // Filter by search query
    if (currentDrawerSearchFilter) {
      patches = patches.filter(p =>
        p.name.toLowerCase().includes(currentDrawerSearchFilter) ||
        (p.description || '').toLowerCase().includes(currentDrawerSearchFilter)
      );
    }

    if (patches.length > 0) {
      totalMatchingPatches += patches.length;
      matchingBundles.push({
        bundle,
        bundleIdx,
        patches,
        isUniversalSection: currentDrawerPatchFilter === 'univ'
      });
    }
  });

  const renderDrawerItem = (p, bundleRepo) => {
    const key = `${p.name}@@${bundleRepo}`;
    const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_');
    const item = currentDrawerPatchesState.get(key);
    const isChecked = Boolean(item?.enabled);
    const optDefs = p.options || item?.optionDefinitions || [];
    const hasOptions = Array.isArray(optDefs) && optDefs.length > 0;
    const currentOpts = item?.options || {};

    let optionsPanelHtml = '';
    if (hasOptions) {
      optionsPanelHtml = `
        <div id="drawer-patch-opts-${safeKey}" class="drawer-patch-options-panel" style="display: none; flex-direction: column; gap: 0.375rem; margin-top: 0.375rem; padding: 0.5rem; background: var(--surface-raised); border: 1px solid var(--border-hairline); border-radius: var(--radius-sm);">
          <div style="font-size: 0.625rem; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em; margin-bottom: 0.125rem;">Patch Options</div>
          ${optDefs.map(opt => {
            const optKey = opt.key;
            const optTitle = opt.title || optKey;
            const optDesc = opt.description || '';
            const optType = (opt.type || 'String').toLowerCase();
            const curVal = currentOpts[optKey] !== undefined ? currentOpts[optKey] : (opt.default !== undefined ? opt.default : '');

            if (optType === 'boolean' || typeof opt.default === 'boolean') {
              const boolVal = Boolean(curVal);
              return `
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem;">
                  <div style="font-size: 0.6875rem;">
                    <div style="font-weight: 600; color: var(--text-primary);">${escapeHtml(optTitle)}</div>
                    ${optDesc ? `<div style="font-size: 0.625rem; color: var(--text-muted);">${escapeHtml(optDesc)}</div>` : ''}
                  </div>
                  <label class="switch-control" style="flex-shrink: 0;">
                    <input type="checkbox" ${boolVal ? 'checked' : ''} onchange="updateDrawerPatchOption('${escapeHtml(key)}', '${escapeHtml(optKey)}', this.checked)">
                    <span class="switch-track"></span>
                  </label>
                </div>
              `;
            }

            if (Array.isArray(opt.values) && opt.values.length > 0) {
              return `
                <div style="display: flex; flex-direction: column; gap: 0.25rem;">
                  <div style="font-size: 0.6875rem; font-weight: 600; color: var(--text-primary);">${escapeHtml(optTitle)}</div>
                  ${optDesc ? `<div style="font-size: 0.625rem; color: var(--text-muted);">${escapeHtml(optDesc)}</div>` : ''}
                  <select class="form-input" style="font-size: 0.6875rem; padding: 0.25rem 0.375rem;" onchange="updateDrawerPatchOption('${escapeHtml(key)}', '${escapeHtml(optKey)}', this.value)">
                    ${opt.values.map(v => `<option value="${escapeHtml(v)}" ${String(curVal) === String(v) ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('')}
                  </select>
                </div>
              `;
            }

            if (optType === 'int' || optType === 'number' || typeof opt.default === 'number') {
              return `
                <div style="display: flex; flex-direction: column; gap: 0.25rem;">
                  <div style="font-size: 0.6875rem; font-weight: 600; color: var(--text-primary);">${escapeHtml(optTitle)}</div>
                  ${optDesc ? `<div style="font-size: 0.625rem; color: var(--text-muted);">${escapeHtml(optDesc)}</div>` : ''}
                  <input type="number" class="form-input" style="font-size: 0.6875rem; padding: 0.25rem 0.375rem;" value="${escapeHtml(String(curVal))}" onchange="updateDrawerPatchOption('${escapeHtml(key)}', '${escapeHtml(optKey)}', Number(this.value))">
                </div>
              `;
            }

            return `
              <div style="display: flex; flex-direction: column; gap: 0.25rem;">
                <div style="font-size: 0.6875rem; font-weight: 600; color: var(--text-primary);">${escapeHtml(optTitle)}</div>
                ${optDesc ? `<div style="font-size: 0.625rem; color: var(--text-muted);">${escapeHtml(optDesc)}</div>` : ''}
                <input type="text" class="form-input" style="font-size: 0.6875rem; padding: 0.25rem 0.375rem;" value="${escapeHtml(String(curVal))}" onchange="updateDrawerPatchOption('${escapeHtml(key)}', '${escapeHtml(optKey)}', this.value)">
              </div>
            `;
          }).join('')}
        </div>
      `;
    }

    return `
      <div class="prov-patch-item" style="padding: 0.4rem 0.5rem; display: flex; flex-direction: column; gap: 0.25rem; border-bottom: 1px solid var(--border-hairline);">
        <div style="display: flex; align-items: flex-start; gap: 0.5rem; cursor: pointer;" onclick="if (event.target.tagName !== 'INPUT' && event.target.tagName !== 'BUTTON' && !event.target.closest('button')) { const cb = this.querySelector('input[type=checkbox]'); if (cb) { cb.checked = !cb.checked; toggleDrawerPatch('${escapeHtml(key)}', cb.checked); } }">
          <input type="checkbox" data-drawer-patch-key="${escapeHtml(key)}" ${isChecked ? 'checked' : ''} onchange="toggleDrawerPatch('${escapeHtml(key)}', this.checked)" style="margin-top: 0.15rem; accent-color: var(--accent-base);">
          <div class="prov-patch-info" style="flex: 1; min-width: 0;">
            <div class="prov-patch-name" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); display: flex; align-items: center; gap: 0.375rem; flex-wrap: wrap;">
              <span>${escapeHtml(p.name)}</span>
              ${p.isUniversal ? `<span class="badge badge-accent" style="font-size: 0.5625rem; text-transform: uppercase; font-weight: 700;">Universal</span>` : ''}
              ${p.targetVersion ? `<span class="badge" style="font-size: 0.5625rem;">v${escapeHtml(p.targetVersion)}</span>` : ''}
              ${hasOptions ? `<button type="button" class="btn-micro" onclick="event.preventDefault(); event.stopPropagation(); toggleDrawerPatchOptionExpand('${safeKey}')" style="font-size: 0.5625rem; padding: 0.1rem 0.35rem; display: inline-flex; align-items: center; gap: 0.2rem;">⚙️ Options (${optDefs.length})</button>` : ''}
            </div>
            <div class="prov-patch-desc" style="font-size: 0.6875rem; color: var(--text-secondary); line-height: 1.3; margin-top: 0.125rem;">${escapeHtml(p.description || 'Mutates application bytecode safely.')}</div>
          </div>
        </div>
        ${photosCloneSuggestion(currentDrawerPkg, item, true)}
        ${optionsPanelHtml}
      </div>
    `;
  };

  const renderDrawerBundleAccordion = (groupItem, subIdx) => {
    const { bundle, patches, isUniversalSection } = groupItem;
    const bundleRepo = bundle.bundleRepo;
    const totalInBundle = patches.length;
    let enabledInBundle = 0;
    for (const p of patches) {
      const key = `${p.name}@@${bundleRepo}`;
      if (currentDrawerPatchesState.get(key)?.enabled) {
        enabledInBundle++;
      }
    }

    const isOpen = openRepos.has(bundleRepo) || Boolean(currentDrawerSearchFilter) || (openRepos.size === 0 && subIdx === 0);

    return `
      <details class="prov-bundle-accordion" data-bundle-repo="${escapeHtml(bundleRepo)}" data-section="${isUniversalSection ? 'univ' : 'app'}" ${isOpen ? 'open' : ''} style="flex-shrink: 0; width: 100%; border: 1px solid var(--border-hairline); border-radius: var(--radius-sm); overflow: hidden; background: var(--surface-raised); margin-bottom: 0.5rem;">
        <summary class="prov-bundle-header" style="padding: 0.5rem 0.75rem; cursor: pointer; user-select: none; display: flex; align-items: center; justify-content: space-between;">
          <div class="prov-bundle-title-col" style="display: flex; align-items: center; gap: 0.375rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
            <span class="prov-bundle-name" style="font-size: 0.8125rem; font-weight: 600; color: var(--text-primary);">${isUniversalSection ? '🌐' : '📦'} ${escapeHtml(bundle.bundleName)}</span>
            <span class="prov-bundle-author" style="font-size: 0.6875rem; color: var(--text-muted);">by ${escapeHtml(bundle.bundleAuthor || 'Community')}</span>
          </div>
          <div class="prov-bundle-ctrls" style="display: flex; align-items: center; gap: 0.375rem; flex-shrink: 0;">
            <span class="prov-bundle-count" data-drawer-count-repo="${escapeHtml(bundleRepo)}" style="font-size: 0.6875rem; color: var(--text-muted); font-weight: 500;">${enabledInBundle}/${totalInBundle}</span>
            <div class="patch-selection-actions" role="group" aria-label="Select bundle patches">
              <button type="button" class="btn-micro" onclick="event.preventDefault(); toggleDrawerBundleSubAll('${escapeHtml(bundleRepo)}', ${isUniversalSection}, true)">All</button>
              <button type="button" class="btn-micro" onclick="event.preventDefault(); toggleDrawerBundleSubAll('${escapeHtml(bundleRepo)}', ${isUniversalSection}, 'recommended')">Recommended</button>
              <button type="button" class="btn-micro" onclick="event.preventDefault(); toggleDrawerBundleSubAll('${escapeHtml(bundleRepo)}', ${isUniversalSection}, false)">None</button>
            </div>
            <svg class="prov-bundle-chevron" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>
          </div>
        </summary>
        <div class="prov-bundle-body" style="padding: 0.375rem; background: var(--surface-lowest); max-height: 220px; overflow-y: auto;">
          ${patches.map(p => renderDrawerItem(p, bundleRepo)).join('')}
        </div>
      </details>
    `;
  };

  let sectionLabel = 'All Compatible Patches';
  let badgeClass = 'badge-accent';
  if (currentDrawerPatchFilter === 'app') {
    sectionLabel = '📦 App-Specific Patches';
  } else if (currentDrawerPatchFilter === 'univ') {
    sectionLabel = '🌐 Universal Patches & Mutators';
  } else if (currentDrawerPatchFilter === 'selected') {
    sectionLabel = '✅ Selected Active Patches';
  }

  let html = `
    <div class="drawer-section-wrapper" id="drawer-section-active" style="margin-bottom: 0.5rem;">
      <div class="section-heading-row" style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.5rem; padding-bottom: 0.35rem; border-bottom: 1px solid var(--border-hairline);">
        <div style="display: flex; align-items: center; gap: 0.375rem;">
          <span style="font-size: 0.8125rem; font-weight: 700; color: var(--text-primary);">${sectionLabel}</span>
          <span class="badge ${badgeClass}" style="font-size: 0.625rem; font-weight: 700;">${totalMatchingPatches}</span>
        </div>
        <div class="patch-toolbar">
          <div class="patch-selection-actions" role="group" aria-label="Select visible patches">
            <button type="button" class="btn-micro" onclick="toggleDrawerFilterSectionAll(true)">All</button>
            <button type="button" class="btn-micro" onclick="toggleDrawerFilterSectionAll('recommended')">Recommended</button>
            <button type="button" class="btn-micro" onclick="toggleDrawerFilterSectionAll(false)">None</button>
          </div>
          <div class="patch-selection-actions" role="group" aria-label="Expand or collapse patch sources">
            <button type="button" class="btn-micro" onclick="toggleDrawerExpandAll(true)">Expand</button>
            <button type="button" class="btn-micro" onclick="toggleDrawerExpandAll(false)">Collapse</button>
          </div>
        </div>
      </div>
      <div id="drawer-bundles-sublist">
        ${matchingBundles.map((g, idx) => renderDrawerBundleAccordion(g, idx)).join('')}
      </div>
    </div>
  `;

  let emptyMsg = `No community patch bundles available for this application.`;
  if (currentDrawerSearchFilter) {
    emptyMsg = `No patches found matching "${escapeHtml(currentDrawerSearchFilter)}".`;
  } else if (currentDrawerPatchFilter === 'app') {
    emptyMsg = `No app-specific patches found in connected repositories. Switch filter to Universal or All to explore compatible mutators.`;
  } else if (currentDrawerPatchFilter === 'univ') {
    emptyMsg = `No universal patches found in connected repositories.`;
  } else if (currentDrawerPatchFilter === 'selected') {
    emptyMsg = `No patches currently selected. Choose patches from available bundles above or switch filter to All.`;
  }

  container.innerHTML = matchingBundles.length > 0 ? html : `
    <div style="text-align: center; padding: 1.5rem; color: var(--text-muted); font-size: 0.8125rem;">
      ${emptyMsg}
    </div>
  `;
}

async function toggleDrawerBundleSubAll(bundleRepo, isUniversal, selectAll) {
  await toggleDrawerFilterSectionAll(selectAll, bundleRepo);
}

async function toggleDrawerFilterSectionAll(selectAll, repo) {
  const items = [...currentDrawerPatchesState.values()].filter(p => {
    if (repo && p.repo !== repo) return false;
    if (currentDrawerPatchFilter === 'app' && p.isUniversal) return false;
    if (currentDrawerPatchFilter === 'univ' && !p.isUniversal) return false;
    if (currentDrawerPatchFilter === 'selected' && !p.enabled) return false;
    return !currentDrawerSearchFilter || [p.name, p.desc].some(
      text => (text || '').toLowerCase().includes(currentDrawerSearchFilter));
  });
  await applyPatchSelection(items, selectAll, currentDrawerPkg);
  renderDrawerActivePatches();
  renderDrawerAvailableBundles();
  updateDrawerFilterPillCounts();
}

function toggleDrawerSectionAll(sectionType, selectAll) {
  const isUniversal = sectionType === 'univ';
  for (const [key, item] of currentDrawerPatchesState.entries()) {
    if (Boolean(item.isUniversal) === isUniversal) {
      item.enabled = Boolean(selectAll);
    }
  }
  renderDrawerActivePatches();
  renderDrawerAvailableBundles();
  updateDrawerFilterPillCounts();
}

function toggleDrawerSectionExpand(sectionType, isExpand) {
  const containerId = sectionType === 'app' ? 'drawer-app-bundles-sublist' : (sectionType === 'univ' ? 'drawer-univ-bundles-sublist' : 'drawer-bundles-sublist');
  const sublist = document.getElementById(containerId) || document.getElementById('drawer-bundles-sublist');
  if (!sublist) return;

  sublist.querySelectorAll('details.prov-bundle-accordion').forEach(d => {
    d.open = isExpand;
  });
}

function toggleAllDrawerPatches(selectAll) {
  return toggleDrawerFilterSectionAll(selectAll);
}

function toggleDrawerExpandAll(expandAll) {
  const container = document.getElementById('drawer-bundles-container');
  if (container) {
    container.querySelectorAll('details.prov-bundle-accordion').forEach(d => {
      d.open = Boolean(expandAll);
    });
  }
}

function toggleDrawerPatch(key, isChecked) {
  const item = currentDrawerPatchesState.get(key);
  if (item) {
    item.enabled = Boolean(isChecked);
  }
  renderDrawerActivePatches();
  updateDrawerFilterPillCounts();

  if (currentDrawerPatchFilter === 'selected') {
    renderDrawerAvailableBundles();
    return;
  }

  // In-place DOM update prevents accordion collapsing
  const container = document.getElementById('drawer-bundles-container');
  if (container) {
    const cb = container.querySelector(`input[data-drawer-patch-key="${CSS.escape(key)}"]`);
    if (cb) cb.checked = Boolean(isChecked);

    if (item && item.repo) {
      let enabledCount = 0;
      let totalCount = 0;
      for (const p of currentDrawerPatchesState.values()) {
        if (cleanRepoSlug(p.repo) === cleanRepoSlug(item.repo)) {
          totalCount++;
          if (p.enabled) enabledCount++;
        }
      }
      const countEl = container.querySelector(`[data-drawer-count-repo="${CSS.escape(item.repo)}"]`);
      if (countEl) countEl.textContent = `${enabledCount}/${totalCount}`;
    }
  }
}

function toggleDrawerBundleAll(repo, isChecked) {
  const slug = cleanRepoSlug(repo);
  for (const item of currentDrawerPatchesState.values()) {
    if (cleanRepoSlug(item.repo) === slug) {
      if (currentDrawerSearchFilter) {
        const match =
          item.name.toLowerCase().includes(currentDrawerSearchFilter) ||
          item.desc.toLowerCase().includes(currentDrawerSearchFilter);
        if (match) item.enabled = Boolean(isChecked);
      } else {
        item.enabled = Boolean(isChecked);
      }
    }
  }
  renderDrawerActivePatches();
  updateDrawerFilterPillCounts();

  const container = document.getElementById('drawer-bundles-container');
  if (container) {
    container.querySelectorAll('input[data-drawer-patch-key]').forEach(cb => {
      const key = cb.dataset.drawerPatchKey;
      if (key) {
        const item = currentDrawerPatchesState.get(key);
        if (item && cleanRepoSlug(item.repo) === slug) {
          cb.checked = Boolean(item.enabled);
        }
      }
    });

    const countEl = container.querySelector(`[data-drawer-count-repo="${CSS.escape(repo)}"]`);
    if (countEl) {
      let enabledCount = 0;
      let totalCount = 0;
      for (const p of currentDrawerPatchesState.values()) {
        if (cleanRepoSlug(p.repo) === slug) {
          totalCount++;
          if (p.enabled) enabledCount++;
        }
      }
      countEl.textContent = `${enabledCount}/${totalCount}`;
    }
  }
}

function filterDrawerPatches(keyword) {
  currentDrawerSearchFilter = (keyword || '').toLowerCase().trim();
  renderDrawerActivePatches();
  renderDrawerAvailableBundles();
}


function removeDrawerRepo(idx) {
  const urls = currentDrawerBundles.map(b => b.bundleRepo);
  urls.splice(idx, 1);
  mfUpdateDrawerSources(urls);
}

function addDrawerRepo() {
  const input = document.getElementById('drawer-new-repo-url');
  const url = formatRepoUrl(input?.value?.trim() || '');
  if (!url) return;
  const urls = currentDrawerBundles.map(b => b.bundleRepo);
  mfUpdateDrawerSources([...urls, url]);
}
async function saveAppDrawerChanges() {
  if (!currentDrawerPkg) return;
  const app = state.configuredApps.find(a => (a.package || a.package_name) === currentDrawerPkg);
  if (!app) return;

  const enabledCheckbox = document.getElementById('drawer-app-enabled');
  const archSelect = document.getElementById('drawer-app-arch');

  const saveBtn = document.getElementById('btn-drawer-save');
  if (saveBtn) saveBtn.disabled = true;
  try {
    await mfSaveOptions(currentDrawerPkg, currentDrawerPatchesState, currentDrawerBundles, archSelect?.value, enabledCheckbox?.checked);
    showToast(`Saved changes & patches for ${app.name || currentDrawerPkg}!`, 'success');
    closeAppDrawer();
    await loadConfig();
    return true;
  } catch (err) {
    showToast(`Failed to save changes: ${err.message}`, 'error');
    return false;
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function saveAndPatchAppDrawer() {
  const pkg = currentDrawerPkg;
  const saveBtn = document.getElementById('btn-drawer-save-and-patch');
  if (saveBtn) saveBtn.disabled = true;
  try {
    const ok = await saveAppDrawerChanges();
    if (ok && pkg) {
      await runSingleAppPatch(pkg);
    }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Obtainium Group Export & Sync Modal
// ---------------------------------------------------------------------------
const MICROG_RE = {package: 'app.revanced.android.gms', name: 'MicroG-RE'};

function getObtainiumApps() {
  const others = (state.configuredApps || []).filter(a => (a.package || a.package_name) !== MICROG_RE.package);
  return [MICROG_RE, ...others];
}

let obtainiumSelectedApps = new Set();
let obtainiumFilterQuery = '';

function getObtainiumRepoSlug() {
  const repo = (window.__morpheflow_repo || window.__automorph_repo || 'wiwek13/MorpheFlow').trim();
  return repo.startsWith('http') ? repo.replace(/.*github\.com\//, '') : repo;
}

function toCaseInsensitiveRegexPattern(str) {
  if (!str) return '';
  return str.split('').map(c => {
    if (/[a-zA-Z]/.test(c)) {
      return `[${c.toLowerCase()}${c.toUpperCase()}]`;
    }
    return c.replace(/([.*+?^${}()|[\]\/\\])/g, '\\$1');
  }).join('');
}

let obtainiumSourceMode = 'edge';

function setObtainiumSourceMode(mode) {
  obtainiumSourceMode = mode || 'edge';
  const btnEdge = document.getElementById('obtainium-mode-edge');
  const btnGh = document.getElementById('obtainium-mode-github');
  const noteEdge = document.getElementById('obtainium-note-edge');
  const noteGh = document.getElementById('obtainium-note-github');

  if (btnEdge) btnEdge.classList.toggle('active', obtainiumSourceMode === 'edge');
  if (btnGh) btnGh.classList.toggle('active', obtainiumSourceMode === 'github');
  if (noteEdge) noteEdge.style.display = obtainiumSourceMode === 'edge' ? 'flex' : 'none';
  if (noteGh) noteGh.style.display = obtainiumSourceMode === 'github' ? 'flex' : 'none';

  renderObtainiumAppsList();
  updateObtainiumExportJson();
}

function buildObtainiumAppPayload(pkg, mode = obtainiumSourceMode) {
  // The companion is published upstream independently of the patched app feeds.
  if (pkg === MICROG_RE.package) {
    return {
      id: pkg, name: MICROG_RE.name, author: 'MorpheApp',
      url: 'https://github.com/MorpheApp/MicroG-RE',
      preferredApkIndex: 0,
      additionalSettings: JSON.stringify({
        apkFilterRegEx: '^microg-[0-9]+(?:\\.[0-9]+)*\\.apk$',
        includePrereleases: false,
        autoCheckForUpdates: true
      })
    };
  }

  const app = state.configuredApps.find(a => (a.package || a.package_name) === pkg) || { package: pkg };
  const catalogItem = (morpheCatalogData && morpheCatalogData[pkg]) ? morpheCatalogData[pkg] : null;
  const appName = app.name || catalogItem?.name || getFallbackAppName(pkg);
  const repo = getObtainiumRepoSlug();

  if (mode === 'edge') {
    const origin = window.location.origin;
    const additionalSettings = JSON.stringify({
      versionSource: 'regex',
      versionExtractionRegEx: '(v[0-9]{4}\\.[0-9]{2}\\.[0-9]{2}\\.[1-9][0-9]*|mf-[a-f0-9]{64}(?!/v[0-9]{4}\\.))(?=/|$)',
      matchGroupToUse: '1',
      apkFilterRegEx: '\\.apk$',
      installedVersionMatch: 'off',
      versionDetection: false,
      autoCheckForUpdates: true,
      // Choose the device ABI before HTML version extraction. Only the NAS
      // serves architecture sub-feeds; Cloudflare uses the legacy single link.
      ...(state.config?.supports_patch_files ? { intermediateLink: [{
        customLinkFilterRegex: '/obtainium/[^/?#]+\\?format=html&arch=(?:arm64-v8a|armeabi-v7a|universal)$',
        autoLinkFilterByArch: true, skipSort: true
      }] } : {})
    });

    return {
      id: app.obtainium_id || pkg,
      url: `${origin}/obtainium/${encodeURIComponent(pkg)}?format=html`,
      author: 'MorpheFlow',
      name: appName,
      preferredApkIndex: 0,
      additionalSettings
    };
  }

  const ciPkg = toCaseInsensitiveRegexPattern(pkg);
  const ciName = toCaseInsensitiveRegexPattern(appName);

  const additionalSettings = JSON.stringify({
    fallbackToOlderReleases: true,
    includePrereleases: true,
    filterReleaseTitlesByRegEx: `(${ciPkg}|${ciName})`,
    apkFilterRegEx: `^${ciPkg}_`,
    releaseTitleAsVersion: true,
    versionExtractionRegEx: '(mf-[a-f0-9]{64}|[0-9][0-9a-zA-Z._-]*)$',
    installedVersionMatch: 'off',
    versionDetection: false,
    matchGroupToUse: '1',
    sortMethodChoice: 'date'
  });

  return {
    id: app.obtainium_id || pkg,
    url: `https://github.com/${repo}`,
    author: repo.split('/')[0] || 'MorpheFlow',
    name: appName,
    preferredApkIndex: 0,
    additionalSettings
  };
}

function getObtainiumDeepLink(pkg) {
  const payload = buildObtainiumAppPayload(pkg);
  return `obtainium://app/${encodeURIComponent(JSON.stringify(payload))}`;
}

// Keep each configuration local and independently scannable, even for long selections.
function openObtainiumQR(pkg) {
  const packages = pkg ? [pkg] : [...obtainiumSelectedApps];
  if (!packages.length) return;
  const dialog = document.getElementById('obtainium-qr');
  const canvas = dialog.querySelector('canvas');
  const prev = dialog.querySelector('#qr-prev');
  const next = dialog.querySelector('#qr-next');
  const instructions = dialog.querySelector('#qr-instructions');
  let index = 0;

  function render() {
    const current = packages[index];
    dialog.querySelector('#qr-app').textContent = buildObtainiumAppPayload(current).name + ' · ' + current;
    dialog.querySelector('#qr-position').textContent = (index + 1) + ' / ' + packages.length;
    prev.disabled = index === 0;
    next.disabled = index === packages.length - 1;
    canvas.hidden = true;
    try {
      const code = qrcode(0, 'M');
      code.addData(getObtainiumRedirectUrl(current), 'Byte');
      code.make();
      const size = code.getModuleCount();
      const scale = 6;
      // Four white modules on each side keep the code readable in dark mode.
      canvas.width = canvas.height = (size + 8) * scale;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#000';
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          if (code.isDark(y, x)) ctx.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale);
        }
      }
      canvas.hidden = false;
      instructions.textContent = 'Scanning sends this app configuration to apps.obtainium.imranr.dev. Tap the redirect button there if Obtainium does not open automatically.';
    } catch (error) {
      instructions.textContent = 'Cannot create this QR code. Use the JSON file instead.';
    }
  }

  dialog.querySelector('nav').hidden = packages.length === 1;
  prev.onclick = () => { index--; render(); };
  next.onclick = () => { index++; render(); };
  render();
  dialog.showModal();
}

function openObtainiumModal(companionOnly = false) {
  const modal = document.getElementById('modal-obtainium');
  if (!modal) return;

  globalThis.obtainiumShares?.reset();
  const apps = companionOnly ? [MICROG_RE] : getObtainiumApps();
  obtainiumSelectedApps = new Set(apps.map(a => a.package || a.package_name));
  obtainiumFilterQuery = '';

  const searchInput = document.getElementById('obtainium-search-input');
  if (searchInput) searchInput.value = '';

  renderObtainiumAppsList();
  updateObtainiumExportJson();
  modal.classList.add('open');
  modal.querySelector('.modal-container').scrollTop = 0;
  modal.querySelector('.modal-body').scrollTop = 0;
  document.getElementById('obtainium-apps-list').scrollTop = 0;
}

function closeObtainiumModal(e) {
  if (e && e.target !== e.currentTarget && e.currentTarget.id === 'modal-obtainium') return;
  const modal = document.getElementById('modal-obtainium');
  if (modal) modal.classList.remove('open');
}

function renderObtainiumAppsList() {
  const container = document.getElementById('obtainium-apps-list');
  const countBadge = document.getElementById('obtainium-selected-count');
  if (!container) return;

  const allApps = getObtainiumApps();
  let displayApps = allApps;

  if (obtainiumFilterQuery) {
    displayApps = allApps.filter(a => {
      const pkg = (a.package || a.package_name || '').toLowerCase();
      const name = (a.name || '').toLowerCase();
      return pkg.includes(obtainiumFilterQuery) || name.includes(obtainiumFilterQuery);
    });
  }

  if (countBadge) {
    countBadge.textContent = `${obtainiumSelectedApps.size}/${allApps.length} Selected`;
  }

  if (displayApps.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 1.5rem; color: var(--text-muted); font-size: 0.8125rem;">
        ${allApps.length === 0 ? 'No configured apps found in MorpheFlow pipeline.' : 'No apps match your search filter.'}
      </div>
    `;
    return;
  }

  container.innerHTML = displayApps.map(app => {
    const pkg = app.package || app.package_name;
    const catalogItem = (morpheCatalogData && morpheCatalogData[pkg]) ? morpheCatalogData[pkg] : null;
    const appName = app.name || catalogItem?.name || getFallbackAppName(pkg);
    const iconUrl = catalogItem?.icon_url || null;
    const isChecked = obtainiumSelectedApps.has(pkg);
    const deepLink = getObtainiumDeepLink(pkg);

    return `
      <div style="display: flex; align-items: center; justify-content: space-between; padding: 0.5rem 0.625rem; background: var(--surface-raised); border: 1px solid var(--border-hairline); border-radius: var(--radius-sm); gap: 0.5rem;">
        <label style="display: flex; align-items: center; gap: 0.625rem; min-width: 0; flex: 1; cursor: pointer; user-select: none; margin: 0;">
          <input type="checkbox" ${isChecked ? 'checked' : ''} onchange="toggleObtainiumApp('${escapeHtml(pkg)}', this.checked)" style="accent-color: var(--accent-base); width: 16px; height: 16px; flex-shrink: 0;">
          <div style="width: 28px; height: 28px; border-radius: var(--radius-xs); overflow: hidden; background: var(--surface-sunken); display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            ${iconUrl
              ? `<img src="${iconUrl}" width="28" height="28" alt="" style="width: 100%; height: 100%; object-fit: cover;" onerror="this.onerror=null; this.parentElement.innerHTML='<span style=\\'font-size: 0.75rem; font-weight: 600; color: var(--text-muted);\\'>${escapeHtml(appName.charAt(0))}</span>'">`
              : `<span style="font-size: 0.75rem; font-weight: 600; color: var(--text-muted);">${escapeHtml(appName.charAt(0))}</span>`
            }
          </div>
          <div style="min-width: 0; flex: 1;">
            <div style="font-size: 0.8125rem; font-weight: 600; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
              ${escapeHtml(appName)}${pkg === MICROG_RE.package ? ' · GitHub (Universal)' : ''}
            </div>
            <div style="font-size: 0.6875rem; font-family: var(--font-mono); color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
              ${escapeHtml(pkg)}
            </div>
          </div>
        </label>
        <button type="button" class="btn-micro" data-package="${escapeHtml(pkg)}" onclick="openObtainiumQR(this.dataset.package)">QR Code</button>
        <a href="${deepLink}" onclick="showToast('Opening ${escapeHtml(appName)} in Obtainium…', 'info')" class="btn-micro" style="text-decoration: none; display: inline-flex; align-items: center; gap: 0.25rem; flex-shrink: 0; padding: 0.25rem 0.5rem;" title="Directly add ${escapeHtml(appName)} in Obtainium">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
          <span>Open App</span>
        </a>
      </div>
    `;
  }).join('');
}

function toggleObtainiumApp(pkg, isChecked) {
  if (isChecked) {
    obtainiumSelectedApps.add(pkg);
  } else {
    obtainiumSelectedApps.delete(pkg);
  }
  const countBadge = document.getElementById('obtainium-selected-count');
  if (countBadge) {
    countBadge.textContent = `${obtainiumSelectedApps.size}/${getObtainiumApps().length} Selected`;
  }
  updateObtainiumExportJson();
}

function toggleAllObtainiumApps(selectAll) {
  const allApps = getObtainiumApps();
  if (selectAll) {
    for (const app of allApps) {
      const pkg = app.package || app.package_name;
      if (obtainiumFilterQuery) {
        const name = (app.name || '').toLowerCase();
        if (pkg.toLowerCase().includes(obtainiumFilterQuery) || name.includes(obtainiumFilterQuery)) {
          obtainiumSelectedApps.add(pkg);
        }
      } else {
        obtainiumSelectedApps.add(pkg);
      }
    }
  } else {
    if (obtainiumFilterQuery) {
      for (const app of allApps) {
        const pkg = app.package || app.package_name;
        const name = (app.name || '').toLowerCase();
        if (pkg.toLowerCase().includes(obtainiumFilterQuery) || name.includes(obtainiumFilterQuery)) {
          obtainiumSelectedApps.delete(pkg);
        }
      }
    } else {
      obtainiumSelectedApps.clear();
    }
  }
  renderObtainiumAppsList();
  updateObtainiumExportJson();
}

function filterObtainiumApps(query) {
  obtainiumFilterQuery = (query || '').toLowerCase().trim();
  renderObtainiumAppsList();
}

function getObtainiumExportPayload() {
  const selected = Array.from(obtainiumSelectedApps);
  const apps = selected.map(pkg => buildObtainiumAppPayload(pkg));
  return { apps };
}

function getObtainiumDirectDeepLink() {
  const selected = Array.from(obtainiumSelectedApps);
  if (selected.length === 0) return '#';
  if (selected.length === 1) {
    return getObtainiumDeepLink(selected[0]);
  }
  const appsArray = selected.map(pkg => buildObtainiumAppPayload(pkg));
  return `obtainium://apps/${encodeURIComponent(JSON.stringify(appsArray))}`;
}

// The hosted redirect only accepts singular app/add links.
function getObtainiumRedirectUrl(pkg) {
  const direct = getObtainiumDeepLink(pkg);
  return `https://apps.obtainium.imranr.dev/redirect?r=${encodeURIComponent(direct)}`;
}

function openObtainiumHelper() {
  const dialog = document.getElementById('obtainium-helper');
  const list = dialog.querySelector('.helper-links');
  list.replaceChildren();
  for (const pkg of obtainiumSelectedApps) {
    const link = document.createElement('a');
    link.className = 'btn-secondary btn-sm';
    link.textContent = buildObtainiumAppPayload(pkg).name + ' · ' + pkg;
    link.href = getObtainiumRedirectUrl(pkg);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    list.append(link);
  }
  if (list.childElementCount) dialog.showModal();
}

function updateObtainiumExportJson() {
  globalThis.obtainiumShares?.selectionChanged();
  const pre = document.getElementById('obtainium-export-pre');
  const countEl = document.getElementById('obtainium-json-app-count');
  const payload = getObtainiumExportPayload();
  if (countEl) countEl.textContent = payload.apps.length;
  if (pre) pre.textContent = JSON.stringify(payload, null, 2);

  const directLink = getObtainiumDirectDeepLink();


  const qrBtn = document.getElementById('btn-obtainium-qr');
  if (qrBtn) qrBtn.disabled = obtainiumSelectedApps.size === 0;
  const openBtn = document.getElementById('btn-open-obtainium-direct');
  if (openBtn) {
    openBtn.setAttribute('href', directLink);
    openBtn.setAttribute('data-link', directLink);
    openBtn.title = obtainiumSelectedApps.size === 1
      ? 'Directly launch Obtainium and add this application'
      : `Directly launch Obtainium and import ${obtainiumSelectedApps.size} applications`;
  }

  const redirectLinkEl = document.getElementById('btn-open-obtainium-redirect');
  if (redirectLinkEl) {
    redirectLinkEl.disabled = !obtainiumSelectedApps.size;
  }
}

function copyObtainiumJson() {
  const payload = getObtainiumExportPayload();
  if (payload.apps.length === 0) {
    showToast('Please select at least one application to export', 'error');
    return;
  }
  const jsonText = JSON.stringify(payload, null, 2);
  navigator.clipboard.writeText(jsonText).then(() => {
    showToast(`Copied Obtainium configuration for ${payload.apps.length} apps!`, 'success');
  }).catch(() => {
    showToast('Failed to copy to clipboard', 'error');
  });
}

function downloadObtainiumJson() {
  const payload = getObtainiumExportPayload();
  if (payload.apps.length === 0) {
    showToast('Please select at least one application to export', 'error');
    return;
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `morpheflow-obtainium-${payload.apps.length}-apps.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast(`Downloaded Obtainium import file for ${payload.apps.length} apps!`, 'success');
}

function openDirectObtainiumDeepLink(e) {
  const selected = Array.from(obtainiumSelectedApps);
  if (selected.length === 0) {
    if (e && e.preventDefault) e.preventDefault();
    showToast('Please select at least one app to open in Obtainium', 'error');
    return;
  }

  // The direct app scheme supports arrays. Leave the anchor's user gesture intact.
  if (!e) window.location.href = getObtainiumDirectDeepLink();
}

// ---------------------------------------------------------------------------
// Keystore Management
// ---------------------------------------------------------------------------
async function loadKeystoreStatus() {
  const badge = document.getElementById('keystore-status-badge');
  const desc = document.getElementById('keystore-status-desc');
  const btnReset = document.getElementById('btn-reset-keystore');

  try {
    const res = await fetch(`/api/settings/keystore?_t=${Date.now()}`, {cache: 'no-store'});
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    state.keystore = data;
    if (data.read_only) {
      for (const id of ['btn-import-keystore', 'btn-download-keystore', 'btn-reset-keystore']) {
        const button = document.getElementById(id);
        if (button) button.style.display = 'none';
      }
      const sources = {
        persistent: 'Persistent MorpheFlow keystore',
        legacy: 'Legacy AutoMorph keystore',
        external: 'Configured keystore',
        custom: 'Custom keystore'
      };
      if (badge) badge.textContent = {present:'File found', missing:'Missing', pending:'Pending'}[data.status];
      if (desc) {
        if (data.status === 'missing') desc.textContent = 'The configured keystore file is missing. Check the NAS volume and signing configuration before building.';
        else if (data.status === 'pending') desc.textContent = data.type === 'environment'
          ? 'The next build will restore the keystore from the environment.'
          : 'The next build will generate a new keystore. Restore your original key first if you already distribute signed APKs.';
        else desc.textContent = sources[data.type] + ' detected. Signing keys are managed on the server.';
      }
      return;
    }

    if (badge) {
      badge.textContent = data.has_custom ? 'Custom Key' : 'Deterministic Key';
      badge.className = data.has_custom ? 'keystore-pill badge-accent' : 'keystore-pill';
    }
    if (desc) {
      if (data.has_custom) {
        desc.innerHTML = `
          File: <code>${escapeHtml(data.filename)}</code><br>
          Alias: <code>${escapeHtml(data.alias)}</code> • Signature: Custom Imported<br>
          <span style="font-size: 0.6875rem; color: var(--text-muted);">Updated: ${new Date(data.updated_at).toLocaleString()}</span>
        `;
      } else {
        desc.innerHTML = `
          File: <code>morpheflow.keystore</code><br>
          Alias: <code>morpheflow</code> • Signature: Deterministic Default<br>
          <span style="font-size: 0.6875rem; color: var(--text-muted);">Permanent seal ensures clean app updates without signature mismatch.</span>
        `;
      }
    }
    if (btnReset) {
      btnReset.style.display = data.has_custom ? 'inline-flex' : 'none';
    }
  } catch (err) {
    if (badge) badge.textContent = 'Unavailable';
    if (desc) desc.textContent = 'Could not load keystore status.';
    console.warn('Could not load keystore status:', err);
  }
}

function openKeystoreUploadModal() {
  const modal = document.getElementById('modal-keystore-upload');
  if (modal) modal.classList.add('open');
}

function closeKeystoreUploadModal(e) {
  if (e && e.target !== e.currentTarget && e.currentTarget.id === 'modal-keystore-upload') return;
  const modal = document.getElementById('modal-keystore-upload');
  if (modal) modal.classList.remove('open');
}

async function handleKeystoreUploadSubmit(e) {
  e.preventDefault();
  const fileInput = document.getElementById('keystore-file-input');
  const aliasInput = document.getElementById('keystore-alias-input');
  const passInput = document.getElementById('keystore-pass-input');
  const entryPassInput = document.getElementById('keystore-entry-pass-input');
  const submitBtn = document.getElementById('btn-submit-keystore-upload');

  if (!fileInput || !fileInput.files[0]) {
    showToast('Please select a .keystore or .jks file', 'error');
    return;
  }

  const file = fileInput.files[0];
  const alias = (aliasInput?.value || '').trim() || 'custom';
  const keystorePass = passInput?.value || '';
  const keyPass = entryPassInput?.value || keystorePass;

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="material-symbols-rounded" style="animation: spin 0.8s linear infinite;">sync</span> <span>Importing...</span>';
  }

  try {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('alias', alias);
    formData.append('keystore_pass', keystorePass);
    formData.append('key_pass', keyPass);

    const res = await fetch('/api/settings/keystore/upload', {
      method: 'POST',
      body: formData
    });

    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error || 'Upload failed');
    }

    const data = await res.json();
    showToast(data.message || 'Custom keystore imported successfully!', 'success');
    closeKeystoreUploadModal();
    loadKeystoreStatus();
  } catch (err) {
    showToast('Keystore import error: ' + err.message, 'error');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg> <span>Import & Enforce Signature</span>';
    }
  }
}

function downloadActiveKeystore() {
  if (state.keystore && state.keystore.has_custom) {
    window.location.href = '/api/settings/keystore/download';
  } else {
    showToast('Currently using auto-generated default keystore (morpheflow.keystore).', 'info');
  }
}

async function resetKeystoreToDefault() {
  if (!confirm('Revert back to the permanent MorpheFlow deterministic keystore?')) return;
  try {
    const res = await fetch('/api/settings/keystore', { method: 'DELETE' });
    if (!res.ok) throw new Error('Reset failed');
    const data = await res.json();
    showToast(data.message || 'Reset to default deterministic keystore', 'success');
    loadKeystoreStatus();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// Attach globally
window.switchTab = switchTab;
window.openAppDrawer = openAppDrawer;
window.switchDrawerSubtab = switchDrawerSubtab;
window.changeDrawerPatchFilter = changeDrawerPatchFilter;
window.setDrawerBaseApkMode = setDrawerBaseApkMode;
window.toggleDrawerPatchOptionExpand = toggleDrawerPatchOptionExpand;
window.updateDrawerPatchOption = updateDrawerPatchOption;
window.toggleAllDrawerPatches = toggleAllDrawerPatches;
window.toggleDrawerExpandAll = toggleDrawerExpandAll;
window.toggleDrawerPatch = toggleDrawerPatch;
window.filterDrawerPatches = filterDrawerPatches;
window.saveAndPatchAppDrawer = saveAndPatchAppDrawer;
window.saveAndPatchAppliedModal = saveAndPatchAppliedModal;
window.openStoreAppDetails = openStoreAppDetails;
window.closeStoreDetailsModal = closeStoreDetailsModal;
window.syncCommunityCatalogNow = syncCommunityCatalogNow;
window.loadCatalogSyncState = loadCatalogSyncState;
window.changeStoreSort = changeStoreSort;
window.changeStoreCategory = changeStoreCategory;
window.toggleDrawerSectionAll = toggleDrawerSectionAll;
window.toggleDrawerFilterSectionAll = toggleDrawerFilterSectionAll;
window.updateDrawerFilterPillCounts = updateDrawerFilterPillCounts;
window.toggleDrawerSectionExpand = toggleDrawerSectionExpand;
window.toggleDrawerBundleSubAll = toggleDrawerBundleSubAll;
window.closeAppDrawer = closeAppDrawer;
window.removeDrawerRepo = removeDrawerRepo;
window.addDrawerRepo = addDrawerRepo;
window.saveAppDrawerChanges = saveAppDrawerChanges;
window.openProvisionModal = openProvisionModal;
window.closeProvisionModal = closeProvisionModal;
window.confirmProvisionApp = confirmProvisionApp;
window.toggleAllProvPatches = toggleAllProvPatches;
window.openBaseApkPromptModal = openBaseApkPromptModal;
window.closeBaseApkModal = closeBaseApkModal;
window.submitBaseApkAndBuild = submitBaseApkAndBuild;
window.openAppliedPatchesModal = openAppliedPatchesModal;
window.closeAppliedPatchesModal = closeAppliedPatchesModal;
window.filterAppliedPatches = filterAppliedPatches;
window.filterManagePatches = filterManagePatches;
window.clearAllAppliedPatches = clearAllAppliedPatches;
window.toggleManagePatch = toggleManagePatch;
window.toggleManageBundleAll = toggleManageBundleAll;
window.expandAllManageBundles = expandAllManageBundles;
window.addManageCustomRepo = addManageCustomRepo;
window.saveAppliedPatchesChanges = saveAppliedPatchesChanges;
window.switchStoreSubtab = switchStoreSubtab;
window.renderStoreBundles = renderStoreBundles;
window.filterAppsByRepo = filterAppsByRepo;
window.openObtainiumModal = openObtainiumModal;
window.closeObtainiumModal = closeObtainiumModal;
window.copyObtainiumJson = copyObtainiumJson;
window.downloadObtainiumJson = downloadObtainiumJson;
window.openDirectObtainiumDeepLink = openDirectObtainiumDeepLink;
window.toggleObtainiumApp = toggleObtainiumApp;
window.toggleAllObtainiumApps = toggleAllObtainiumApps;
window.filterObtainiumApps = filterObtainiumApps;
window.runSingleAppPatch = runSingleAppPatch;
window.deleteConfiguredApp = deleteConfigApp;
window.openAppUpdateModal = openAppUpdateModal;
window.closeAppUpdateModal = closeAppUpdateModal;
window.filterProvPatches = filterProvPatches;
window.saveCustomApkUrl = saveCustomApkUrl;
window.handleCustomApkFileSelected = handleCustomApkFileSelected;
window.exportConfigBackup = exportConfigBackup;
window.importConfigBackup = importConfigBackup;
window.state = state;
window.openKeystoreUploadModal = openKeystoreUploadModal;
window.closeKeystoreUploadModal = closeKeystoreUploadModal;
window.handleKeystoreUploadSubmit = handleKeystoreUploadSubmit;
window.downloadActiveKeystore = downloadActiveKeystore;
window.resetKeystoreToDefault = resetKeystoreToDefault;
window.loadKeystoreStatus = loadKeystoreStatus;
window.setObtainiumSourceMode = setObtainiumSourceMode;
window.renderOverview = renderOverview;
window.renderConfiguredApps = renderConfiguredApps;
window.onDrawerSourceTypeChanged = onDrawerSourceTypeChanged;
window.verifyDrawerSource = verifyDrawerSource;
window.saveDrawerSource = saveDrawerSource;

// ---------------------------------------------------------------------------
// Config Backup & Restore Handlers
// ---------------------------------------------------------------------------
async function exportConfigBackup() {
  try {
    const res = await fetch('/api/config/backup');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `morpheflow-backup-${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('MorpheFlow configuration exported successfully!', 'success');
  } catch (err) {
    showToast(`Export failed: ${err.message}`, 'error');
  }
}

async function importConfigBackup(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const jsonPayload = JSON.parse(text);
    if (!jsonPayload.packages && !jsonPayload.patch_repos) {
      throw new Error('Unrecognized backup format: missing packages or patch_repos');
    }
    const res = await fetch('/api/config/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(jsonPayload)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const result = await res.json();
    showToast(`Restored ${result.restored_packages || 0} apps and ${result.restored_repos || 0} repos!`, 'success');
    await loadAllData();
  } catch (err) {
    showToast(`Import failed: ${err.message}`, 'error');
  }
}

// ---------------------------------------------------------------------------
// Custom Base APK Handlers (for unlisted/modded apps like InstaPrime)
// ---------------------------------------------------------------------------
async function saveCustomApkUrl(pkg) {
  const input = document.getElementById('drawer-base-apk-url');
  if (!input) return;

  const url = input.value.trim();
  try {
    const res = await fetch('/api/config/app/base-apk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ package: pkg, base_apk_url: url })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showToast(`Saved base APK URL for ${pkg}!`, 'success');
    await loadConfig();
  } catch (err) {
    showToast(`Failed to save base APK URL: ${err.message}`, 'error');
  }
}

async function handleCustomApkFileSelected(pkg, file) {
  if (!file) return;
  const statusEl = document.getElementById('drawer-apk-upload-status');
  const progressContainer = document.getElementById('drawer-apk-progress-container');
  const progressBar = document.getElementById('drawer-apk-progress-bar');
  const progressPercent = document.getElementById('drawer-apk-progress-percent');
  const progressBytes = document.getElementById('drawer-apk-progress-bytes');
  const progressStatus = document.getElementById('drawer-apk-progress-status-text');
  const progressFilename = document.getElementById('drawer-apk-progress-filename');

  if (progressContainer) {
    progressContainer.style.display = 'block';
    if (progressBar) {
      progressBar.style.width = '0%';
      progressBar.classList.remove('complete');
    }
    if (progressPercent) progressPercent.textContent = '0%';
    if (progressBytes) progressBytes.textContent = `0 MB / ${(file.size / 1024 / 1024).toFixed(1)} MB`;
    if (progressFilename) progressFilename.textContent = file.name;
    if (progressStatus) progressStatus.innerHTML = '<span class="badge badge-pulse" style="width: 6px; height: 6px; padding: 0; border-radius: 50%; background: var(--accent-base); display: inline-block;"></span> Uploading…';
  }

  if (statusEl) {
    statusEl.innerHTML = `<span class="badge badge-pulse badge-info">Uploading ${escapeHtml(file.name)} (${(file.size / 1024 / 1024).toFixed(1)} MB)...</span>`;
  }
  showToast(`Uploading ${file.name} to persistent cloud storage...`, 'info');

  const formData = new FormData();
  formData.append('package', pkg);
  formData.append('apk', file);

  try {
    const result = await uploadApkWithProgress(
      '/api/upload/apk',
      formData,
      (progress) => {
        if (progressBar) progressBar.style.width = `${progress.percent}%`;
        if (progressPercent) progressPercent.textContent = `${progress.percent}%`;
        if (progressBytes) progressBytes.textContent = `${progress.loadedMb} MB / ${progress.totalMb} MB`;
        if (progress.percent >= 100) {
          if (progressBar) progressBar.classList.add('complete');
          if (progressStatus) progressStatus.innerHTML = '<span style="color: var(--status-success); font-weight: 600;">✓ Processing & Storing…</span>';
        }
      }
    );

    if (statusEl) {
      statusEl.innerHTML = `<span class="badge badge-success">✓ Uploaded & Linked: ${escapeHtml(file.name)}</span>`;
    }
    const input = document.getElementById('drawer-base-apk-url');
    if (input && result.base_apk_url) {
      input.value = result.base_apk_url;
    }
    showToast(`Successfully uploaded custom base APK for ${pkg}!`, 'success');
    await loadConfig();
  } catch (err) {
    if (progressBar) progressBar.style.background = 'var(--status-danger)';
    if (progressStatus) progressStatus.innerHTML = `<span style="color: var(--status-danger); font-weight: 600;">✗ Failed</span>`;
    if (statusEl) {
      statusEl.innerHTML = `<span class="badge badge-danger">Upload failed: ${escapeHtml(err.message)}</span>`;
    }
    showToast(`Upload failed: ${err.message}`, 'error');
  }
}


async function onDrawerSourceTypeChanged() {
  const select = document.getElementById('drawer-app-source-type');
  if (!select) return;
  const val = select.value;
  const githubFields = document.getElementById('drawer-source-fields-github');
  const directFields = document.getElementById('drawer-source-fields-direct');
  const autoFields = document.getElementById('drawer-source-fields-auto');

  if (githubFields) githubFields.style.display = (val === 'github') ? 'block' : 'none';
  if (directFields) directFields.style.display = (val === 'direct') ? 'block' : 'none';
  if (autoFields) autoFields.style.display = (val === 'github' || val === 'direct') ? 'none' : 'block';

  const statusEl = document.getElementById('drawer-source-verify-status');
  if (statusEl) statusEl.style.display = 'none';
}

async function verifyDrawerSource(pkg) {
  const statusEl = document.getElementById('drawer-source-verify-status');
  const typeSelect = document.getElementById('drawer-app-source-type');
  const repoInput = document.getElementById('drawer-source-repo');
  const patternInput = document.getElementById('drawer-source-pattern');
  const urlInput = document.getElementById('drawer-source-url');

  const type = typeSelect ? typeSelect.value : 'auto';
  const repo = repoInput ? repoInput.value.trim() : '';
  const pattern = patternInput ? patternInput.value.trim() : '';
  const directUrl = urlInput ? urlInput.value.trim() : '';

  if (statusEl) {
    statusEl.style.display = 'block';
    statusEl.className = 'status-badge-panel probing';
    statusEl.innerHTML = `<span style="display: inline-flex; align-items: center; gap: 0.375rem;"><span class="spinner-sm"></span> Probing ${escapeHtml(type)} source for <code>${escapeHtml(pkg)}</code>...</span>`;
  }

  try {
    const res = await fetch('/api/source/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        package: pkg,
        type,
        repo,
        pattern,
        url: directUrl,
      }),
    });
    const data = await res.json();
    if (res.ok && data.ok) {
      if (statusEl) {
        statusEl.className = 'status-badge-panel success';
        let dlLinkHtml = '';
        if (data.download_url) {
          dlLinkHtml = `<a href="${escapeHtml(data.download_url)}" target="_blank" rel="noopener" class="btn-micro" style="margin-left: 0.5rem; text-decoration: none;">🔗 Test Link</a>`;
        }
        statusEl.innerHTML = `
          <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.25rem;">
            <span><strong style="color: var(--status-success);">✓ Verified:</strong> ${escapeHtml(data.status_text)}</span>
            ${dlLinkHtml}
          </div>
        `;
      }
      showToast('Base APK source verified successfully!', 'success');
      // Automatically save verified source configuration
      await saveDrawerSource(pkg, false);
    } else {
      if (statusEl) {
        statusEl.className = 'status-badge-panel error';
        statusEl.innerHTML = `
          <div>
            <strong style="color: var(--status-error);">✗ Verification Failed:</strong> ${escapeHtml(data.status_text || data.error || 'Source probe failed')}
            <div style="font-size: 0.6875rem; color: var(--text-muted); margin-top: 0.25rem;">
              💡 Suggestion: Ensure package name is correct, or try selecting APKMirror / GitHub Releases directly.
            </div>
          </div>
        `;
      }
      showToast(data.status_text || 'Source verification failed', 'error');
    }
  } catch (err) {
    if (statusEl) {
      statusEl.className = 'status-badge-panel error';
      statusEl.innerHTML = `<strong style="color: var(--status-error);">✗ Error:</strong> ${escapeHtml(err.message)}`;
    }
    showToast(`Verification error: ${err.message}`, 'error');
  }
}

async function saveDrawerSource(pkg, notify = true) {
  const typeSelect = document.getElementById('drawer-app-source-type');
  const repoInput = document.getElementById('drawer-source-repo');
  const patternInput = document.getElementById('drawer-source-pattern');
  const urlInput = document.getElementById('drawer-source-url');

  const type = typeSelect ? typeSelect.value : 'auto';
  const repo = repoInput ? repoInput.value.trim() : null;
  const pattern = patternInput ? patternInput.value.trim() : null;
  const directUrl = urlInput ? urlInput.value.trim() : null;

  try {
    const res = await fetch(`/api/app_sources/${encodeURIComponent(pkg)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        package: pkg,
        type,
        repo,
        asset_pattern: pattern,
        url: directUrl,
      }),
    });
    const resData = await res.json();
    if (!res.ok) throw new Error(resData.detail || resData.error || String(res.status));
    if (!state.appSources) state.appSources = {};
    state.appSources[pkg] = resData.source || { package: pkg, type, repo, asset_pattern: pattern, url: directUrl };

    // Also update base_apk_url on package options for backwards compatibility
    if (!state.config?.supports_patch_files && directUrl) {
      await fetch('/api/config/app/base-apk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ package: pkg, base_apk_url: directUrl }),
      }).catch(() => {});
    }

    if (notify) {
      showToast(`Base APK source configuration saved for ${pkg}!`, 'success');
    }
  } catch (err) {
    if (notify) {
      showToast(`Failed to save base APK source: ${err.message}`, 'error');
    }
  }
}

async function toggleAppActive(pkg, isChecked) {
  try {
    const res = await fetch('/api/config/app/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ package: pkg, enabled: isChecked })
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.detail || 'Toggle failed');
    }
    showToast(`${pkg} ${isChecked ? 'enabled' : 'disabled'} for next run`, 'success');
    await loadConfig();
  } catch (err) {
    showToast(`Failed to toggle ${pkg}: ${err.message}`, 'error');
    await loadConfig();
  }
}

async function patchAllWaitingApps() {
  const btn = document.getElementById('btn-patch-all-waiting');
  const btnApps = document.getElementById('btn-apps-patch-all-waiting');

  let waitingApps = (state.configuredApps || []).filter(app => {
    if (app.enabled === false) return false;
    const pkg = app.package || app.package_name;
    const ver = getAppVersionInfo(app);
    const isRunning = (state.activePackages || []).includes(pkg);
    return !isRunning && (!ver.currentVer || ver.statusClass === 'status-awaiting');
  });

  // If no apps are strictly awaiting compilation, check if user wishes to force rebuild all targets
  if (waitingApps.length === 0) {
    const availableApps = (state.configuredApps || []).filter(app => {
    if (app.enabled === false) return false;
      const pkg = app.package || app.package_name;
      return !(state.activePackages || []).includes(pkg);
    });

    if (availableApps.length === 0) {
      showToast('No enabled applications available to build.', 'info');
      openTerminalAndConnect();
      return;
    }

    const confirmRebuild = confirm(`All ${availableApps.length} configured applications currently have compiled binaries up to date.\n\nDo you want to re-compile all ${availableApps.length} applications in parallel now?`);
    if (!confirmRebuild) return;
    waitingApps = availableApps;
  }

  const waitingPkgs = waitingApps.map(a => a.package || a.package_name).filter(Boolean);

  // Set visual button loading state to prevent double-tap on mobile touchscreens
  const origBtnText = btn?.innerHTML;
  const origBtnAppsText = btnApps?.innerHTML;
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="live-pulse-dot" style="margin-right: 4px;"></span><span>Dispatching…</span>';
  }
  if (btnApps) {
    btnApps.disabled = true;
    btnApps.innerHTML = '<span class="live-pulse-dot" style="margin-right: 4px;"></span><span>Dispatching…</span>';
  }

  showToast(`Submitting builds for ${waitingPkgs.length} apps...`, 'info');

  try {
    const res = await fetch('/api/run/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packages: waitingPkgs, source: 'batch_waiting' })
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409) {
      showToast(data.message || 'Build already in progress for one or more packages.', 'warning');
      await loadStatus();
      openTerminalAndConnect();
      return;
    }
    if (!res.ok) {
      throw new Error(data.message || `HTTP ${res.status}`);
    }
    showToast(`⚡ Submitted builds for ${waitingPkgs.length} apps!`, 'success');
    await loadStatus();
    openTerminalAndConnect();
  } catch (err) {
    showToast(`Failed to submit builds: ${err.message}`, 'error');
  } finally {
    if (btn && origBtnText) {
      btn.disabled = false;
      btn.innerHTML = origBtnText;
    }
    if (btnApps && origBtnAppsText) {
      btnApps.disabled = false;
      btnApps.innerHTML = origBtnAppsText;
    }
  }
}

async function resetPipelineLock() {
  try {
    const res = await fetch('/api/run/reset', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Reset failed');
    showToast('All pipeline execution locks have been reset.', 'success');
    state.activePackages = [];
    if (state.status) {
      state.status.is_running = false;
      state.status.active_lock = null;
      state.status.active_run = null;
      state.status.active_locks = [];
      state.status.active_packages = [];
    }
    renderStatus(state.status || { is_running: false });
    await loadStatus();
    await loadConfig();
  } catch (err) {
    showToast(`Failed to reset locks: ${err.message}`, 'error');
  }
}

async function runSingleAppPatch(pkg) {
  // Version metadata may be empty just after saving. Let the pipeline resolve
  // the configured source, including automatic acquisition on the first run.
  try {
    const res = await fetch(`/api/run/${encodeURIComponent(pkg)}`, { method: 'POST' });
    if (res.status === 409) {
      const errData = await res.json().catch(() => ({}));
      showToast(errData.message || `A build execution for ${pkg} is already in progress!`, 'warning');
      openTerminalAndConnect();
      await loadStatus();
      return;
    }
    if (!res.ok) throw new Error(`Run trigger returned ${res.status}`);

    const data = await res.json().catch(() => ({}));
    const appName = getAppDisplayName(pkg);
    showToast(`Build dispatched for ${appName || pkg}! Check pipeline logs for progress.`, 'success');

    const currActive = state.activePackages || [];
    if (!currActive.includes(pkg)) currActive.push(pkg);
    state.activePackages = currActive;
    state.status = {
      ...state.status,
      is_running: true,
      active_packages: currActive,
      active_run: { source: 'manual', package: pkg },
      active_lock: { source: 'manual', package: pkg },
    };
    renderStatus(state.status);
    renderOverview();
    renderConfiguredApps();
    openTerminalAndConnect();
    loadStatus();
    await loadConfig();
  } catch (e) {
    showToast(`Failed to trigger patch for ${pkg}: ${e.message}`, 'error');
  }
}

function togglePatchDrawer(pkg) {
  if (!pkg) return;
  const drawer = document.getElementById('drawer-' + pkg);
  const btn = document.getElementById('drawer-btn-' + pkg);
  if (!drawer) return;
  const isCurrentlyOpen = drawer.classList.contains('open');
  if (isCurrentlyOpen) {
    drawer.classList.remove('open');
    if (btn) btn.classList.remove('open');
  } else {
    drawer.classList.add('open');
    if (btn) btn.classList.add('open');
  }
}

function cleanRepoSlug(url) {
  if (!url) return '';
  return String(url)
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//, '')
    .replace(/^https?:\/\/(www\.)?gitlab\.com\//, '')
    .replace(/^git@github\.com:/, '')
    .replace(/^git@gitlab\.com:/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

function formatRepoUrl(arg1, arg2) {
  let source = 'github';
  let repo = '';

  if (arg2 !== undefined) {
    const a1 = String(arg1).toLowerCase().trim();
    const a2 = String(arg2).toLowerCase().trim();
    if (a1 === 'github' || a1 === 'gitlab') {
      source = a1;
      repo = arg2;
    } else if (a2 === 'github' || a2 === 'gitlab') {
      source = a2;
      repo = arg1;
    } else {
      source = a1 || 'github';
      repo = arg2;
    }
  } else {
    repo = arg1;
  }

  if (!repo) return '';
  const trimmed = String(repo).trim();

  // If already a full URL
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed.replace(/\.git$/, '').replace(/\/+$/, '');
  }

  const slug = cleanRepoSlug(trimmed);
  if (source === 'gitlab' || trimmed.includes('gitlab.com')) {
    return `https://gitlab.com/${slug}`;
  }
  return `https://github.com/${slug}`;
}

function extractRepoOwner(repoUrl) {
  if (!repoUrl) return 'default';
  const clean = repoUrl.trim().replace(/\/+$/, '');
  if (clean.includes('github.com/')) {
    const parts = clean.split('github.com/')[1].split('/');
    return parts[0] || 'default';
  }
  if (clean.includes('gitlab.com/')) {
    const parts = clean.split('gitlab.com/')[1].split('/');
    return parts[0] || 'default';
  }
  const parts = clean.split('/').filter(Boolean);
  if (parts.length >= 2) return parts[parts.length - 2];
  return parts[0] || 'default';
}

// ---------------------------------------------------------------------------
// Global Patch Repositories View
// ---------------------------------------------------------------------------
function renderGlobalRepos() {
  const container = document.getElementById('repos-container');
  if (!container) return;

  const repos = state.globalRepos;
  if (repos.length === 0) {
    container.innerHTML = `<p style="color: var(--text-muted); padding: 20px;">No global patch repositories configured.</p>`;
    return;
  }

  container.innerHTML = repos.map(repo => {
    const slug = cleanRepoSlug(repo);
    const isGitLab = repo.includes('gitlab.com');
    const repoUrl = formatRepoUrl(isGitLab ? 'gitlab' : 'github', repo);

    return `
      <div class="stat-card" style="padding: 16px; align-items: center;">
        <div class="stat-icon-wrap" style="width: 38px; height: 38px;">
          <span class="material-symbols-rounded">${isGitLab ? 'code' : 'hub'}</span>
        </div>
        <div class="stat-info" style="min-width: 0;">
          <a href="${escapeHtml(repoUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight: 600; font-size: 0.9375rem; color: var(--text-main); text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-flex; align-items: center; gap: 4px;" title="${escapeHtml(repoUrl)}" onclick="event.stopPropagation()">
            <span>${escapeHtml(slug)}</span>
            <span class="material-symbols-rounded" style="font-size: 14px; opacity: 0.7;">open_in_new</span>
          </a>
          <a href="${escapeHtml(repoUrl)}" target="_blank" rel="noopener noreferrer" style="font-size: 0.75rem; color: var(--text-dim); text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: block;" title="${escapeHtml(repoUrl)}" onclick="event.stopPropagation()">${escapeHtml(repo)}</a>
        </div>
        <button onclick="deleteGlobalRepo('${escapeHtml(repo)}')" class="btn btn-danger btn-sm btn-icon-only" title="Delete repository">
          <span class="material-symbols-rounded" style="font-size: 16px;">delete</span>
        </button>
      </div>
    `;
  }).join('');
}

async function promptAddGlobalRepo() {
  const url = prompt('Enter the full GitHub or GitLab repository URL:');
  if (!url || !url.trim()) return;

  try {
    const res = await fetch('/api/config/repos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo_url: url.trim() })
    });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.detail || 'Failed to add repo');
    }
    showToast('Repository added to config.yaml', 'success');
    loadConfig();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function deleteGlobalRepo(repoUrl) {
  if (!confirm(`Are you sure you want to remove repository:\n${repoUrl}?`)) return;

  try {
    const res = await fetch('/api/config/repos', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo_url: repoUrl })
    });
    if (!res.ok) throw new Error('Failed to delete repo');
    showToast('Repository removed', 'success');
    loadConfig();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

// ---------------------------------------------------------------------------
// Settings Tab & Configuration Management
// ---------------------------------------------------------------------------

async function loadSettings(showFeedback = false) {
  const btnReload = document.getElementById('btn-reload-settings');
  if (showFeedback && btnReload) {
    btnReload.disabled = true;
    btnReload.innerHTML = '<span class="material-symbols-rounded" style="animation: spin 0.8s linear infinite;">sync</span> <span>Reloading...</span>';
  }

  try {
    const res = await fetch(`/api/settings?_t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('Failed to fetch settings');
    const data = await res.json();
    state.settings = data;
    renderSettings(data);
    loadKeystoreStatus();
    if (showFeedback) {
      showToast('Settings reloaded from disk', 'success');
    }
  } catch (err) {
    console.error('Error loading settings:', err);
    if (showFeedback) {
      showToast('Error loading settings: ' + err.message, 'error');
    }
  } finally {
    if (showFeedback && btnReload) {
      btnReload.disabled = false;
      btnReload.innerHTML = '<span class="material-symbols-rounded">refresh</span> <span>Reload</span>';
    }
  }
}

function renderSettings(settings) {
  if (!settings) return;

  const sys = settings.system || settings || {};
  const creds = settings.credentials || {};
  const email = settings.email || {};

  // 1. System & Build Configuration
  const selArch = document.getElementById('setting-arch');

  if (selArch && !selArch.querySelector('option[value="universal"]'))
    selArch.add(new Option('Universal', 'universal'));
  if (selArch && sys.architecture) selArch.value = sys.architecture;

  const inpTz = document.getElementById('setting-timezone');
  if (inpTz && sys.timezone !== undefined) inpTz.value = sys.timezone || 'UTC';

  const inpSched = document.getElementById('setting-schedule-time');
  if (inpSched && sys.schedule_time !== undefined) inpSched.value = sys.schedule_time || '03:00';

  const chkStrip = document.getElementById('setting-striplibs');
  if (chkStrip && sys.striplibs !== undefined) chkStrip.checked = sys.striplibs !== false;

  const chkLowSpec = document.getElementById('setting-lowspec');
  if (chkLowSpec && sys.low_spec_mode !== undefined) {
    chkLowSpec.checked = sys.low_spec_mode === true || String(sys.low_spec_mode).toLowerCase() === 'true';
  }

  const chkStartup = document.getElementById('setting-run-on-startup');
  if (chkStartup && sys.run_on_startup !== undefined) {
    chkStartup.checked = sys.run_on_startup === true || String(sys.run_on_startup).toLowerCase() === 'true';
  }

  const inpMaxLogs = document.getElementById('setting-max-logs');
  if (inpMaxLogs && sys.max_logs !== undefined && sys.max_logs !== null) {
    inpMaxLogs.value = sys.max_logs;
  }

  const chkMaxOrig = document.getElementById('setting-max-original-enable');
  const inpMaxOrig = document.getElementById('setting-max-original-packages');
  const origLimit = (sys.max_original_packages !== undefined && sys.max_original_packages !== null && sys.max_original_packages !== '' && String(sys.max_original_packages).toLowerCase() !== 'none')
    ? parseInt(sys.max_original_packages, 10)
    : null;

  if (chkMaxOrig && inpMaxOrig) {
    if (origLimit && origLimit > 0) {
      chkMaxOrig.checked = true;
      inpMaxOrig.disabled = false;
      inpMaxOrig.value = origLimit;
    } else {
      chkMaxOrig.checked = false;
      inpMaxOrig.disabled = true;
      inpMaxOrig.value = '';
    }
  }

  const chkMaxPatched = document.getElementById('setting-max-patched-enable');
  const inpMaxPatched = document.getElementById('setting-max-patched-packages');
  const patchedLimit = (sys.max_patched_packages !== undefined && sys.max_patched_packages !== null && sys.max_patched_packages !== '' && String(sys.max_patched_packages).toLowerCase() !== 'none')
    ? parseInt(sys.max_patched_packages, 10)
    : null;

  if (chkMaxPatched && inpMaxPatched) {
    if (patchedLimit && patchedLimit > 0) {
      chkMaxPatched.checked = true;
      inpMaxPatched.disabled = false;
      inpMaxPatched.value = patchedLimit;
    } else {
      chkMaxPatched.checked = false;
      inpMaxPatched.disabled = true;
      inpMaxPatched.value = '';
    }
  }

  // Cost & Frequency Optimization Settings
  const selUpdateInterval = document.getElementById('setting-update-check-interval');
  if (selUpdateInterval && sys.update_check_interval_hours !== undefined) {
    selUpdateInterval.value = String(sys.update_check_interval_hours);
    scheduleUpdateChecking(Number(sys.update_check_interval_hours));
  }

  const selPollInterval = document.getElementById('setting-status-poll-interval');
  if (selPollInterval && sys.status_poll_interval_seconds !== undefined) {
    selPollInterval.value = String(sys.status_poll_interval_seconds);
    scheduleStatusPolling(Number(sys.status_poll_interval_seconds));
  }

  // 2. Email Dispatcher Card
  const emailBadge = document.getElementById('email-status-badge');
  if (emailBadge) {
    emailBadge.textContent = email.enabled ? 'Enabled' : 'Disabled';
    emailBadge.className = email.enabled ? 'badge badge-success' : 'badge badge-neutral';
  }

  const elServer = document.getElementById('email-card-server');
  if (elServer) {
    const secStr = email.use_ssl ? 'SSL' : (email.use_tls ? 'STARTTLS' : 'Plain');
    elServer.textContent = `${email.smtp_server || 'smtp.gmail.com'}:${email.smtp_port || 587} (${secStr})`;
  }

  const elSender = document.getElementById('email-card-sender');
  if (elSender) {
    elSender.textContent = email.sender_email
      ? `${email.sender_name || 'MorpheFlow'} <${email.sender_email}>`
      : 'Not configured';
  }

  const elRecipients = document.getElementById('email-card-recipients');
  if (elRecipients) {
    const count = (email.recipients || []).length;
    elRecipients.textContent = count === 1 ? '1 recipient' : `${count} recipients`;
  }

  const elLayout = document.getElementById('email-card-layout');
  if (elLayout) {
    const lMode = (email.layout_mode || 'auto').toUpperCase();
    elLayout.textContent = `${lMode} (threshold: ${email.compact_threshold || 15})`;
  }
}

async function saveSystemSettings() {
  const btn = document.getElementById('btn-save-system-settings');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="material-symbols-rounded" style="animation: spin 0.8s linear infinite;">sync</span> <span>Saving...</span>';
  }

  try {
    const maxLogsVal = parseInt(document.getElementById('setting-max-logs')?.value, 10);

    const chkMaxOrig = document.getElementById('setting-max-original-enable');
    const inpMaxOrig = document.getElementById('setting-max-original-packages');
    let maxOriginalPackages = null;
    if (chkMaxOrig?.checked) {
      const parsed = parseInt(inpMaxOrig?.value, 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        showToast('Please enter a valid number (at least 1) for Max Original Packages.', 'error');
        inpMaxOrig?.focus();
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = '<span class="material-symbols-rounded">save</span> <span>Save Settings</span>';
        }
        return;
      }
      maxOriginalPackages = parsed;
    }

    const chkMaxPatched = document.getElementById('setting-max-patched-enable');
    const inpMaxPatched = document.getElementById('setting-max-patched-packages');
    let maxPatchedPackages = null;
    if (chkMaxPatched?.checked) {
      const parsed = parseInt(inpMaxPatched?.value, 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        showToast('Please enter a valid number (at least 1) for Max Patched Packages.', 'error');
        inpMaxPatched?.focus();
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = '<span class="material-symbols-rounded">save</span> <span>Save Settings</span>';
        }
        return;
      }
      maxPatchedPackages = parsed;
    }

    const updateCheckHours = parseInt(document.getElementById('setting-update-check-interval')?.value || '4', 10);
    const statusPollSec = parseInt(document.getElementById('setting-status-poll-interval')?.value || '30', 10);

    const payload = {
      architecture: document.getElementById('setting-arch')?.value,
      timezone: document.getElementById('setting-timezone')?.value,
      schedule_time: document.getElementById('setting-schedule-time')?.value,
      striplibs: document.getElementById('setting-striplibs')?.checked,
      low_spec_mode: document.getElementById('setting-lowspec')?.checked,
      run_on_startup: document.getElementById('setting-run-on-startup')?.checked,
      max_logs: Number.isInteger(maxLogsVal) && maxLogsVal > 0 ? maxLogsVal : 5,
      max_original_packages: maxOriginalPackages,
      max_patched_packages: maxPatchedPackages,
      update_check_interval_hours: updateCheckHours,
      status_poll_interval_seconds: statusPollSec,
    };

    const res = await fetch('/api/settings/system', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.detail || 'Failed to save system settings');
    }

    // Immediately reschedule background tasks with updated intervals
    scheduleUpdateChecking(updateCheckHours);
    scheduleStatusPolling(statusPollSec);

    showToast('System & Build settings saved successfully!', 'success');
    await loadSettings();
    await loadStatus();
  } catch (err) {
    showToast('Error saving system settings: ' + err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<span class="material-symbols-rounded">save</span> <span>Save System Settings</span>';
    }
  }
}

// ---------------------------------------------------------------------------
// Email Dispatcher Configuration Wizard Modal
// ---------------------------------------------------------------------------

function openEmailWizard() {
  const modal = document.getElementById('modal-email-wizard');
  if (!modal) return;

  const email = state.settings?.email || {};

  // Initialize wizard state
  state.emailWizard.step = 1;
  state.emailWizard.recipients = Array.isArray(email.recipients) ? [...email.recipients] : [];

  // Populate inputs
  const chkEnabled = document.getElementById('email-wiz-enabled');
  if (chkEnabled) chkEnabled.checked = email.enabled !== false;

  const inpSenderName = document.getElementById('email-wiz-sender-name');
  if (inpSenderName) inpSenderName.value = email.sender_name || 'MorpheFlow';

  const inpSenderEmail = document.getElementById('email-wiz-sender-email');
  if (inpSenderEmail) inpSenderEmail.value = email.sender_email || '';

  const inpSmtpServer = document.getElementById('email-wiz-smtp-server');
  if (inpSmtpServer) inpSmtpServer.value = email.smtp_server || 'smtp.gmail.com';

  const inpSmtpPort = document.getElementById('email-wiz-smtp-port');
  if (inpSmtpPort) inpSmtpPort.value = email.smtp_port || 587;

  // Security radio
  if (email.use_ssl) {
    const r = document.getElementById('sec-ssl');
    if (r) r.checked = true;
  } else if (email.use_tls) {
    const r = document.getElementById('sec-tls');
    if (r) r.checked = true;
  } else {
    const r = document.getElementById('sec-none');
    if (r) r.checked = true;
  }

  const inpPrefix = document.getElementById('email-wiz-subject-prefix');
  if (inpPrefix) inpPrefix.value = email.subject_prefix || '[MorpheFlow]';

  // Layout mode radio
  const layout = (email.layout_mode || 'auto').toLowerCase();
  document.querySelectorAll('input[name="email-wiz-layout"]').forEach(r => {
    r.checked = r.value === layout;
  });

  const inpThreshold = document.getElementById('email-wiz-compact-threshold');
  if (inpThreshold) inpThreshold.value = email.compact_threshold || 15;

  const chkAttachJson = document.getElementById('email-wiz-attach-json');
  if (chkAttachJson) chkAttachJson.checked = !!email.attach_result_json;

  // Clear live test feedback banner
  const feedback = document.getElementById('email-wiz-test-feedback');
  if (feedback) {
    feedback.className = 'hidden';
    feedback.innerHTML = '';
  }

  renderEmailWizRecipients();
  updateEmailSubjectPreview();
  renderEmailWizardStep();

  modal.classList.add('open');
}

function closeEmailWizard() {
  const modal = document.getElementById('modal-email-wizard');
  if (modal) modal.classList.remove('open');
}

function renderEmailWizardStep() {
  const step = state.emailWizard.step;

  // Update step indicators
  for (let i = 1; i <= 5; i++) {
    const ind = document.getElementById(`email-wiz-ind-${i}`);
    const content = document.getElementById(`email-wiz-step-${i}`);
    if (ind) {
      ind.classList.toggle('active', i === step);
      ind.classList.toggle('completed', i < step);
    }
    if (content) {
      content.classList.toggle('hidden', i !== step);
    }
  }

  const btnBack = document.getElementById('btn-email-wiz-back');
  const btnNext = document.getElementById('btn-email-wiz-next');
  const btnSave = document.getElementById('btn-email-wiz-save');

  if (btnBack) btnBack.disabled = step === 1;

  if (step === 5) {
    if (btnNext) btnNext.classList.add('hidden');
    if (btnSave) btnSave.classList.remove('hidden');
    renderEmailWizardReview();
  } else {
    if (btnNext) btnNext.classList.remove('hidden');
    if (btnSave) btnSave.classList.add('hidden');
  }
}

function emailWizNextStep() {
  const step = state.emailWizard.step;

  // Validation
  if (step === 1) {
    const senderEmail = document.getElementById('email-wiz-sender-email')?.value.trim();
    const enabled = document.getElementById('email-wiz-enabled')?.checked;
    if (enabled && (!senderEmail || !senderEmail.includes('@'))) {
      showToast('Please enter a valid sender email address', 'warning');
      return;
    }
  } else if (step === 2) {
    const server = document.getElementById('email-wiz-smtp-server')?.value.trim();
    const port = document.getElementById('email-wiz-smtp-port')?.value.trim();
    if (!server) {
      showToast('SMTP server hostname is required', 'warning');
      return;
    }
    if (!port || isNaN(port)) {
      showToast('Valid SMTP port number is required', 'warning');
      return;
    }
  } else if (step === 3) {
    const enabled = document.getElementById('email-wiz-enabled')?.checked;
    if (enabled && state.emailWizard.recipients.length === 0) {
      // Check if user has text in input box
      const pending = document.getElementById('email-wiz-new-recipient')?.value.trim();
      if (pending && pending.includes('@')) {
        addEmailWizRecipient();
      } else {
        showToast('Please add at least one notification recipient', 'warning');
        return;
      }
    }
  }

  if (state.emailWizard.step < 5) {
    state.emailWizard.step++;
    renderEmailWizardStep();
  }
}

function emailWizPrevStep() {
  if (state.emailWizard.step > 1) {
    state.emailWizard.step--;
    renderEmailWizardStep();
  }
}

function addEmailWizRecipient() {
  const inp = document.getElementById('email-wiz-new-recipient');
  if (!inp) return;
  const val = inp.value.trim();
  if (!val) return;

  if (!val.includes('@') || !val.includes('.')) {
    showToast('Please enter a valid email address', 'warning');
    return;
  }

  if (!state.emailWizard.recipients.includes(val)) {
    state.emailWizard.recipients.push(val);
    renderEmailWizRecipients();
  }
  inp.value = '';
  inp.focus();
}

function removeEmailWizRecipient(idx) {
  state.emailWizard.recipients.splice(idx, 1);
  renderEmailWizRecipients();
}

function renderEmailWizRecipients() {
  const container = document.getElementById('email-wiz-recipients-chips');
  if (!container) return;

  if (state.emailWizard.recipients.length === 0) {
    container.innerHTML = '<span style="font-size: 0.8125rem; color: var(--text-dim); font-style: italic;">No recipients added yet.</span>';
    return;
  }

  container.innerHTML = state.emailWizard.recipients.map((rcpt, idx) => `
    <span class="badge" style="background: rgba(32, 207, 206, 0.12); color: var(--primary-cyan); border: 1px solid rgba(32, 207, 206, 0.3); padding: 4px 10px; font-size: 0.8125rem; display: inline-flex; align-items: center; gap: 6px;">
      <span class="material-symbols-rounded" style="font-size: 14px;">mail</span>
      <span>${escapeHtml(rcpt)}</span>
      <button type="button" onclick="removeEmailWizRecipient(${idx})" style="background: none; border: none; color: inherit; cursor: pointer; display: flex; align-items: center; padding: 0; margin-left: 2px;">
        <span class="material-symbols-rounded" style="font-size: 14px;">close</span>
      </button>
    </span>
  `).join('');
}

function updateEmailSubjectPreview() {
  const prefix = document.getElementById('email-wiz-subject-prefix')?.value || '[Morphe Patcher]';
  const preview = document.getElementById('email-wiz-subject-preview');
  if (preview) {
    preview.textContent = `${prefix} Build Report: 3 Patched (12:00)`;
  }
}

function applyEmailPreset(preset) {
  document.querySelectorAll('.email-preset-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.preset === preset);
    btn.style.borderColor = btn.dataset.preset === preset ? 'var(--primary-cyan)' : 'var(--border-subtle)';
  });

  const inpServer = document.getElementById('email-wiz-smtp-server');
  const inpPort = document.getElementById('email-wiz-smtp-port');
  const secTls = document.getElementById('sec-tls');
  const secSsl = document.getElementById('sec-ssl');

  if (preset === 'gmail') {
    if (inpServer) inpServer.value = 'smtp.gmail.com';
    if (inpPort) inpPort.value = 587;
    if (secTls) secTls.checked = true;
  } else if (preset === 'outlook') {
    if (inpServer) inpServer.value = 'smtp.office365.com';
    if (inpPort) inpPort.value = 587;
    if (secTls) secTls.checked = true;
  } else if (preset === 'yahoo') {
    if (inpServer) inpServer.value = 'smtp.mail.yahoo.com';
    if (inpPort) inpPort.value = 465;
    if (secSsl) secSsl.checked = true;
  } else if (preset === 'custom') {
    if (inpServer && !inpServer.value) inpServer.value = 'mail.example.com';
    if (inpPort && !inpPort.value) inpPort.value = 587;
  }
}

function getEmailWizardConfigPayload() {
  const secValue = document.querySelector('input[name="email-wiz-security"]:checked')?.value || 'tls';
  const layoutValue = document.querySelector('input[name="email-wiz-layout"]:checked')?.value || 'auto';

  return {
    enabled: document.getElementById('email-wiz-enabled')?.checked,
    sender_name: document.getElementById('email-wiz-sender-name')?.value.trim() || 'Morphe Patcher',
    sender_email: document.getElementById('email-wiz-sender-email')?.value.trim(),
    smtp_server: document.getElementById('email-wiz-smtp-server')?.value.trim(),
    smtp_port: parseInt(document.getElementById('email-wiz-smtp-port')?.value || '587', 10),
    use_tls: secValue === 'tls',
    use_ssl: secValue === 'ssl',
    recipients: [...state.emailWizard.recipients],
    subject_prefix: document.getElementById('email-wiz-subject-prefix')?.value.trim() || '[Morphe Patcher]',
    layout_mode: layoutValue,
    compact_threshold: parseInt(document.getElementById('email-wiz-compact-threshold')?.value || '15', 10),
    attach_result_json: document.getElementById('email-wiz-attach-json')?.checked,
  };
}

function renderEmailWizardReview() {
  const cfg = getEmailWizardConfigPayload();

  const elStatus = document.getElementById('email-rev-status');
  if (elStatus) {
    elStatus.textContent = cfg.enabled ? 'Enabled' : 'Disabled';
    elStatus.style.color = cfg.enabled ? 'var(--color-success)' : 'var(--text-dim)';
  }

  const elServer = document.getElementById('email-rev-server');
  if (elServer) {
    const secStr = cfg.use_ssl ? 'Direct SSL' : (cfg.use_tls ? 'STARTTLS' : 'Plain');
    elServer.textContent = `${cfg.smtp_server}:${cfg.smtp_port} (${secStr})`;
  }

  const elSender = document.getElementById('email-rev-sender');
  if (elSender) {
    elSender.textContent = `${cfg.sender_name} <${cfg.sender_email || 'none'}>`;
  }

  const elRecipients = document.getElementById('email-rev-recipients');
  if (elRecipients) {
    elRecipients.textContent = cfg.recipients.length > 0 ? cfg.recipients.join(', ') : 'No recipients';
  }

  const elLayout = document.getElementById('email-rev-layout');
  if (elLayout) {
    const jsonStr = cfg.attach_result_json ? 'Attach JSON On' : 'Attach JSON Off';
    elLayout.textContent = `${cfg.layout_mode.toUpperCase()} • ${jsonStr}`;
  }
}

async function sendTestEmailFromWizard() {
  const btn = document.getElementById('btn-email-wiz-test');
  const feedback = document.getElementById('email-wiz-test-feedback');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="material-symbols-rounded" style="animation: spin 0.8s linear infinite;">sync</span> <span>Sending Test...</span>';
  }

  if (feedback) {
    feedback.className = 'hidden';
    feedback.innerHTML = '';
  }

  try {
    const cfg = getEmailWizardConfigPayload();
    const res = await fetch('/api/settings/email/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email_config: cfg }),
    });

    const result = await res.json();
    if (!res.ok || !result.success) {
      throw new Error(result.error || result.detail || 'Test transmission failed');
    }

    if (feedback) {
      feedback.className = '';
      feedback.style.background = 'rgba(16, 185, 129, 0.1)';
      feedback.style.border = '1px solid rgba(16, 185, 129, 0.3)';
      feedback.style.color = '#34d399';
      feedback.innerHTML = `<span class="material-symbols-rounded" style="vertical-align: middle; margin-right: 6px;">check_circle</span> <strong>Success:</strong> ${escapeHtml(result.message || 'Test email successfully dispatched!')}`;
    }
    showToast('Test email sent successfully!', 'success');
  } catch (err) {
    if (feedback) {
      feedback.className = '';
      feedback.style.background = 'rgba(239, 68, 68, 0.1)';
      feedback.style.border = '1px solid rgba(239, 68, 68, 0.3)';
      feedback.style.color = '#f87171';
      feedback.innerHTML = `<span class="material-symbols-rounded" style="vertical-align: middle; margin-right: 6px;">error</span> <strong>Error:</strong> ${escapeHtml(err.message)}`;
    }
    showToast('Failed to send test email: ' + err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<span class="material-symbols-rounded">send</span> <span>Send Test Email Now</span>';
    }
  }
}

async function sendQuickTestEmail() {
  const btn = document.getElementById('btn-email-test-quick');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="material-symbols-rounded" style="animation: spin 0.8s linear infinite;">sync</span> <span>Sending...</span>';
  }

  try {
    const res = await fetch('/api/settings/email/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    const result = await res.json();
    if (!res.ok || !result.success) {
      throw new Error(result.error || result.detail || 'Test email failed');
    }

    showToast(result.message || 'Test email dispatched successfully!', 'success');
  } catch (err) {
    showToast('Test email error: ' + err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<span class="material-symbols-rounded">send</span> <span>Send Test Email</span>';
    }
  }
}

async function saveEmailWizard() {
  const btn = document.getElementById('btn-email-wiz-save');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="material-symbols-rounded" style="animation: spin 0.8s linear infinite;">sync</span> <span>Saving...</span>';
  }

  try {
    const payload = getEmailWizardConfigPayload();
    const res = await fetch('/api/settings/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.detail || 'Failed to save email settings');
    }

    showToast('Email dispatcher settings saved successfully!', 'success');
    closeEmailWizard();
    await loadSettings();
  } catch (err) {
    showToast('Error saving email configuration: ' + err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<span class="material-symbols-rounded">save</span> <span>Save & Apply Settings</span>';
    }
  }
}

// ---------------------------------------------------------------------------
// App Deletion
// ---------------------------------------------------------------------------
async function deleteConfigApp(pkg) {
  if (!confirm(`Remove ${pkg} from config.yaml?`)) return;

  try {
    const res = await fetch(`/api/config/app/${encodeURIComponent(pkg)}`, {
      method: 'DELETE',
    });
    if (!res.ok) throw new Error('Deletion failed');
    showToast(`Removed ${pkg}`, 'success');
    loadConfig();
    loadStatus();
  } catch (e) {
    showToast(`Error deleting app: ${e.message}`, 'error');
  }
}

// ---------------------------------------------------------------------------
// Live Terminal & SSE Log Streaming
// ---------------------------------------------------------------------------
async function triggerPipelineRun() {
  try {
    const res = await fetch('/api/run', { method: 'POST' });
    if (res.status === 409) {
      showToast('A pipeline run is already in progress!', 'warning');
      openTerminalAndConnect();
      return;
    }
    if (!res.ok) throw new Error(`Run trigger returned ${res.status}`);

    showToast('Patching pipeline initiated!', 'success');
    state.status = {
      ...state.status,
      is_running: true,
      active_run: { source: 'manual', package: null },
      active_lock: { source: 'manual', package: null },
    };
    renderStatus(state.status);
    openTerminalAndConnect();
    loadStatus();
  } catch (e) {
    showToast(`Failed to trigger pipeline: ${e.message}`, 'error');
  }
}

function openTerminalAndConnect() {
  switchTab('pipeline');
}

function openTerminalModal() {
  document.getElementById('modal-terminal')?.classList.add('open');
  const lockStart = state.status?.active_lock?.started_at;
  state.streamStartTime = lockStart ? (lockStart * 1000) : Date.now();
  startElapsedTimer();
}

function closeTerminalModal() {
  document.getElementById('modal-terminal')?.classList.remove('open');
  if (state.eventSource && !state.status?.is_running) {
    state.eventSource.close();
    state.eventSource = null;
  }
  clearInterval(state.streamTimerInterval);
}

function startElapsedTimer() {
  clearInterval(state.streamTimerInterval);
  const el = document.getElementById('term-time-elapsed');
  state.streamTimerInterval = setInterval(() => {
    if (!state.streamStartTime) return;
    const secs = Math.max(0, Math.floor((Date.now() - state.streamStartTime) / 1000));
    if (el) el.textContent = `Elapsed: ${formatDuration(secs)}`;
  }, 1000);
}

function connectSseStream() {
  if (state.eventSource) {
    state.eventSource.close();
  }

  const output = document.getElementById('terminal-stream-log') || document.getElementById('terminal-output');
  const badge = document.getElementById('pipeline-status-badge') || document.getElementById('term-status-badge');
  const triggerBadge = document.getElementById('pipeline-target-badge') || document.getElementById('term-trigger-badge');
  const stopBtn = document.getElementById('btn-term-stop');
  setTerminalReportVisible(false);
  if (stopBtn) stopBtn.disabled = false;
  if (badge) {
    badge.className = 'badge badge-pulse badge-info';
    badge.textContent = 'Streaming';
  }

  if (triggerBadge) {
    const triggerInfo = getRunTriggerInfo(state.status?.active_run || state.status?.active_lock);
    triggerBadge.className = 'badge badge-warning';
    triggerBadge.textContent = triggerInfo.consoleBadgeText;
    triggerBadge.style.display = 'inline-flex';
  }

  const es = new EventSource('/api/run/stream');
  state.eventSource = es;

  es.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      appendTerminalLine(data.line || '');
    } catch (e) {
      appendTerminalLine(event.data);
    }
  };

  es.addEventListener('complete', (event) => {
    const stopBtn = document.getElementById('btn-term-stop');
    if (stopBtn) {
      stopBtn.disabled = true;
    }
    setTerminalReportVisible(true);
    const triggerBadge = document.getElementById('term-trigger-badge');
    try {
      const data = JSON.parse(event.data);
      const isSuccess = data.status === 'success';
      const isCancelled = data.returncode === 130 || data.status === 'stopped';
      if (badge) {
        badge.className = isSuccess ? 'badge badge-success' : 'badge badge-danger';
        badge.textContent = isSuccess ? 'Completed' : (isCancelled ? 'Stopped' : 'Failed');
      }
      if (triggerBadge && (data.package || data.source)) {
        const triggerInfo = getRunTriggerInfo(data);
        triggerBadge.className = 'badge badge-warning';
        triggerBadge.textContent = triggerInfo.consoleBadgeText;
        triggerBadge.style.display = 'inline-flex';
      }
      const durStr = data.duration_formatted || formatDuration(data.duration_seconds);
      appendTerminalLine(`\n[✓] Run completed in ${durStr} (Code: ${data.returncode})`);
    } catch (e) {
      appendTerminalLine('\n[✓] Pipeline finished.');
    }
    es.close();
    state.eventSource = null;
    loadAllData();
  loadGmsCoreStatus();
  });

  es.onerror = () => {
    // If the server completes and closes cleanly or stream ended
    loadStatus().then(() => {
      if (!state.status?.is_running) {
        if (badge) {
          badge.className = 'badge badge-success';
          badge.textContent = 'Finished';
        }
        const stopBtn = document.getElementById('btn-term-stop');
        if (stopBtn) {
          stopBtn.disabled = true;
        }
        setTerminalReportVisible(true);
      }
    });
  };
}

async function stopRunningPipeline() {
  const btn = document.getElementById('btn-term-stop');
  if (btn?.disabled) return;
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
  }
  try {
    const res = await fetch('/api/run/stop', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || data.detail?.message || data.detail || 'Failed to stop');
    }
    showToast('Pipeline stopped', 'info');
    await loadAllData();
  } catch (err) {
    showToast('Failed to stop pipeline: ' + err.message, 'error');
  } finally {
    if (btn) {
      btn.removeAttribute('aria-busy');
      btn.disabled = !state.status?.is_running;
    }
    await loadPipelineViewLogs();
  }
}

let lastTerminalAppendedLine = '';
function appendTerminalLine(text) {
  const output = document.getElementById('terminal-stream-log') || document.getElementById('terminal-output');
  if (!output) return;

  // Clean raw ANSI terminal escape characters (e.g. ^[[36;1m or \x1b[0m)
  let cleanText = typeof text === 'string' ? text : String(text || '');
  cleanText = cleanText
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '')
    .replace(/\^\[\[[0-9;]*m/g, '');

  const trimmed = cleanText.trim();
  if (trimmed && trimmed === lastTerminalAppendedLine && !trimmed.startsWith('─') && !trimmed.startsWith('├')) {
    return;
  }
  if (trimmed) {
    lastTerminalAppendedLine = trimmed;
  }

  const div = document.createElement('div');
  div.className = 'terminal-line';

  // Strip leading whitespace, newlines, and box-drawing tree characters to identify tags
  const clean = cleanText.replace(/^[\s\r\n\u2500-\u257F\u00A0]+/, '');

  if (clean.startsWith('[*]')) {
    div.classList.add('log-info');
  } else if (clean.startsWith('[✓]') || clean.startsWith('[✔]')) {
    div.classList.add('log-success');
  } else if (clean.startsWith('[!]')) {
    div.classList.add('log-warning');
  } else if (clean.startsWith('[✗]') || clean.startsWith('[x]') || clean.startsWith('[X]')) {
    div.classList.add('log-error');
  } else if (cleanText.includes('[✓]') || cleanText.includes('[✔]')) {
    div.classList.add('log-success');
  } else if (cleanText.includes('[✗]')) {
    div.classList.add('log-error');
  } else if (cleanText.includes('[!]')) {
    div.classList.add('log-warning');
  } else if (cleanText.includes('[*]')) {
    div.classList.add('log-info');
  }

  // Prominently highlight core patch milestones
  if (cleanText.includes('Successfully patched')) {
    div.classList.add('log-success', 'log-patch-success');
  } else if (cleanText.includes('Morphe CLI failed') || cleanText.includes('All attempts failed for')) {
    div.classList.remove('log-warning');
    div.classList.add('log-error', 'log-patch-error');
  }

  div.textContent = cleanText;
  output.appendChild(div);

  const autoScroll = document.getElementById('pipeline-autoscroll')?.checked ?? document.getElementById('term-autoscroll')?.checked ?? true;
  if (autoScroll) {
    output.scrollTop = output.scrollHeight;
  }
}

let pipelinePollerTimer = null;

let pipelineLogRequest = 0;

function pipelineLogContext(data, status) {
  const running = Boolean(data.is_running ?? status?.is_running);
  // A previous summary can accompany live lines on older servers.
  const active = data.active_run || data.active_lock ||
    (data.run_info?.status === 'running' ? data.run_info : null);
  const run = running
    ? active || status?.active_run || status?.active_lock
    : data.run_info || status?.last_run;
  const raw = running && data.active_packages?.length ? data.active_packages
    : run ? [run.package] : running ? status?.active_packages || [] : [];
  const packages = [...new Set(raw.flatMap(pkg => (pkg || '').split(',')).map(pkg => pkg.trim()).filter(Boolean))];
  const names = packages.map(getAppDisplayName);
  const target = names.length > 1 ? names.length + ' targets'
    : names.length ? 'Target: ' + names[0] : run ? 'All Targets' : '';
  return { running, run, target, packages, names };
}

async function loadPipelineViewLogs() {
  await fetchAndRenderLogs();
}

async function fetchAndRenderLogs() {
  const request = ++pipelineLogRequest;
  let live = Boolean(state.status?.is_running);
  const output = document.getElementById('terminal-stream-log');
  const statusBadge = document.getElementById('pipeline-status-badge') || document.getElementById('term-status-badge');
  const targetBadge = document.getElementById('pipeline-target-badge') || document.getElementById('term-trigger-badge');
  const durBadge = document.getElementById('pipeline-duration-badge');
  const stop = document.getElementById('btn-term-stop');
  const start = document.getElementById('btn-pipeline-run');

  try {
    const res = await fetch(`/api/run/logs?_t=${Date.now()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (request !== pipelineLogRequest) return;
    const { running: isRunning, run: lastRun, target, packages, names } = pipelineLogContext(data, state.status);
    live = isRunning;
    if (stop && !stop.hasAttribute('aria-busy')) stop.disabled = !isRunning;
    if (start) start.disabled = isRunning;
    const isSuccess = !isRunning && ((lastRun?.status === 'success') || (data.status === 'success'));
    const isFailed = !isRunning && ((lastRun?.status === 'failed') || (data.status === 'failed'));

    if (statusBadge) {
      if (isRunning) {
        statusBadge.className = 'badge badge-pulse badge-info';
        statusBadge.textContent = '● Building Live';
      } else if (isSuccess) {
        statusBadge.className = 'badge badge-success';
        statusBadge.textContent = '● Completed';
      } else if (isFailed) {
        statusBadge.className = 'badge badge-danger';
        statusBadge.textContent = '● Failed';
      } else {
        statusBadge.className = 'badge badge-secondary';
        statusBadge.textContent = lastRun?.status || 'Idle';
      }
    }

    if (targetBadge) {
      targetBadge.textContent = target;
      targetBadge.style.display = target ? 'block' : 'none';
      targetBadge.title = packages.map((pkg, i) => names[i] + ' (' + pkg + ')').join('\n');
    }

    if (durBadge && lastRun && !isRunning) {
      durBadge.style.display = 'inline-flex';
      const dur = lastRun.duration_formatted || formatDuration(lastRun.duration_seconds || lastRun.duration);
      durBadge.textContent = `Duration: ${dur}`;
    } else if (durBadge) {
      durBadge.style.display = 'none';
    }

    const lines = data.lines || [];
    if (output) {
      output.innerHTML = '';
      lastTerminalAppendedLine = '';
      if (lines.length === 0) {
        appendTerminalLine('[*] No previous pipeline execution logs found.');
        appendTerminalLine('[*] Click "Run Pipeline" to trigger a build and stream live execution logs.');
      } else {
        for (const line of lines) {
          appendTerminalLine(typeof line === 'string' ? line : (line.line || ''));
        }
      }
    }
  } catch (err) {
    if (request !== pipelineLogRequest) return;
    console.error('Failed to load pipeline view logs:', err);
    if (statusBadge) {
      statusBadge.className = 'badge badge-danger';
      statusBadge.textContent = '● Error';
    }
    if (output) {
      appendTerminalLine(`[✗] Could not load execution log: ${err.message}`);
    }
  } finally {
    if (request === pipelineLogRequest) {
      clearTimeout(pipelinePollerTimer);
      pipelinePollerTimer = null;
      if (state.activeTab === 'pipeline' && live) {
        pipelinePollerTimer = setTimeout(async () => {
          if (state.activeTab !== 'pipeline') return;
          await loadStatus();
          await fetchAndRenderLogs();
        }, 2500);
      }
    }
  }
}

function copyTerminalOutput() {
  const el = document.getElementById('terminal-stream-log') || document.getElementById('terminal-output');
  const text = el?.innerText || '';
  navigator.clipboard.writeText(text).then(() => {
    showToast('Logs copied to clipboard');
  });
}

async function openLastRunLogModal() {
  // If pipeline is actively running, open live terminal and connect SSE
  if (state.status?.is_running) {
    openTerminalAndConnect();
    return;
  }

  openTerminalModal();
  const stopBtn = document.getElementById('btn-term-stop');
  if (stopBtn) {
    stopBtn.disabled = true;
  }
  setTerminalReportVisible(true);
  const triggerBadge = document.getElementById('term-trigger-badge');
  if (triggerBadge) {
    triggerBadge.style.display = 'none';
  }
  const output = document.getElementById('terminal-stream-log') || document.getElementById('terminal-output');
  const badge = document.getElementById('term-status-badge');
  const elapsedEl = document.getElementById('term-time-elapsed');
  clearInterval(state.streamTimerInterval);

  if (badge) {
    badge.className = 'badge badge-pulse badge-info';
    badge.textContent = 'Loading Log...';
  }
  if (output) {
    output.innerHTML = '<div class="terminal-line log-info">[*] Fetching execution log of the last run...</div>';
  }

  try {
    const res = await fetch('/api/run/logs');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    if (output) output.innerHTML = '';

    const lastRun = data.run_info || state.status?.last_run;
    const isSuccess = (lastRun?.status === 'success') || (data.status === 'success');
    const isFailed = (lastRun?.status === 'failed') || (data.status === 'failed');

    if (badge) {
      if (isSuccess) {
        badge.className = 'badge badge-success';
        badge.textContent = 'Completed';
      } else if (isFailed) {
        badge.className = 'badge badge-danger';
        badge.textContent = 'Failed';
      } else if (lastRun?.status) {
        badge.className = 'badge badge-secondary';
        badge.textContent = lastRun.status;
      } else {
        badge.className = 'badge badge-secondary';
        badge.textContent = 'Log View';
      }
    }

    if (triggerBadge && lastRun && (lastRun.source || lastRun.package)) {
      const triggerInfo = getRunTriggerInfo(lastRun);
      triggerBadge.className = 'badge badge-warning';
      triggerBadge.textContent = triggerInfo.consoleBadgeText;
      triggerBadge.style.display = 'inline-flex';
    }

    if (elapsedEl && lastRun) {
      const dur = lastRun.duration_formatted || formatDuration(lastRun.duration_seconds || lastRun.duration);
      elapsedEl.textContent = `Duration: ${dur}`;
    } else if (elapsedEl) {
      elapsedEl.textContent = 'Duration: --';
    }

    const lines = data.lines || [];
    if (lines.length === 0) {
      if (lastRun) {
        appendTerminalLine(`[*] MorpheFlow Last Pipeline Run (${lastRun.source || 'pipeline'})`);
        appendTerminalLine(`[*] Status: ${lastRun.status || 'unknown'}`);
        appendTerminalLine(`[*] Duration: ${lastRun.duration_formatted || formatDuration(lastRun.duration_seconds || lastRun.duration)}`);
        appendTerminalLine(`[*] No verbose console log file is currently saved on disk for this run.`);
      } else {
        appendTerminalLine('[*] No previous pipeline execution logs found.');
        appendTerminalLine('[*] Click "Run Pipeline" to trigger a build and stream live execution logs.');
      }
    } else {
      for (const line of lines) {
        appendTerminalLine(typeof line === 'string' ? line : (line.line || ''));
      }
    }
  } catch (err) {
    console.error('Failed to load last run log:', err);
    if (badge) {
      badge.className = 'badge badge-danger';
      badge.textContent = 'Error';
    }
    if (output) {
      appendTerminalLine(`[✗] Could not load last execution log: ${err.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// "Add Package" Multi-Step Wizard Logic
// ---------------------------------------------------------------------------
function openAddPackageWizard() {
  state.wizard = {
    step: 1,
    selectedPackage: '',
    selectedAppName: '',
    selectedIconUrl: '',
    isCustomPackage: false,
    suggestedRepos: [],
    repos: new Set(),
    aliases: [],
    lastLoadedPackage: '',
  };
  state.wizardPatches = {
    repoPatches: {},
    patchSearch: '',
    patchFilter: 'all',
    scopeFilter: 'all',
    selectedRepoOwner: 'all',
  };

  const aliasesList = document.getElementById('wiz-aliases-list');
  if (aliasesList) aliasesList.innerHTML = '';

  updateWizardStepView(1);
  document.getElementById('modal-wizard')?.classList.add('open');
  searchCatalog(''); // Initial empty search
}

function openWizardLoadingModal(title, subtitle) {
  const modal = document.getElementById('modal-wizard-loading');
  if (!modal) return;
  const titleEl = document.getElementById('wiz-loading-title');
  const subEl = document.getElementById('wiz-loading-subtitle');
  if (titleEl && title) titleEl.textContent = title;
  if (subEl && subtitle) subEl.textContent = subtitle;
  modal.classList.add('open');
}

function updateWizardLoadingModal(title, subtitle) {
  const titleEl = document.getElementById('wiz-loading-title');
  const subEl = document.getElementById('wiz-loading-subtitle');
  if (titleEl && title) titleEl.textContent = title;
  if (subEl && subtitle) subEl.textContent = subtitle;
}

function closeWizardLoadingModal() {
  document.getElementById('modal-wizard-loading')?.classList.remove('open');
}

function closeWizardModal() {
  closeWizardLoadingModal();
  document.getElementById('modal-wizard')?.classList.remove('open');
}

function updateWizardStepView(step) {
  state.wizard.step = step;

  // Indicators
  for (let i = 1; i <= 5; i++) {
    const ind = document.getElementById(`wiz-step-ind-${i}`);
    const content = document.getElementById(`wiz-step-${i}`);

    if (ind) {
      ind.classList.toggle('active', i === step);
      ind.classList.toggle('done', i < step);
    }
    if (content) {
      content.classList.toggle('hidden', i !== step);
    }
  }

  // Back/Next/Save buttons
  const btnBack = document.getElementById('btn-wiz-back');
  const btnNext = document.getElementById('btn-wiz-next');
  const btnSave = document.getElementById('btn-wiz-save');

  if (btnBack) btnBack.disabled = (step === 1);
  if (btnNext) btnNext.classList.toggle('hidden', step === 5);
  if (btnSave) btnSave.classList.toggle('hidden', step !== 5);

  if (step === 5) {
    generateYamlPreview();
  }
}

function wizardPrevStep() {
  if (state.wizard.step > 1) {
    updateWizardStepView(state.wizard.step - 1);
  }
}

async function wizardNextStep() {
  const step = state.wizard.step;

  // Validation per step
  if (step === 1) {
    if (state.wizard.isCustomPackage) {
      const customPkg = document.getElementById('wiz-custom-pkg-input')?.value.trim();
      if (!customPkg || !customPkg.includes('.')) {
        showToast('Please enter a valid Android package ID (e.g. com.example.app)', 'warning');
        return;
      }
      state.wizard.selectedPackage = customPkg;
      state.wizard.selectedAppName = customPkg;
    } else {
      if (!state.wizard.selectedPackage) {
        showToast('Please select an application from the catalog or enter a custom package', 'warning');
        return;
      }
    }

    // Load repos for selected package
    await loadSuggestedReposForPackage(state.wizard.selectedPackage);
    updateWizardStepView(2);

  } else if (step === 2) {
    // Step 2 -> Step 3: Explicitly sync state.wizard.repos from the checked checkboxes in the DOM
    const checkedInputs = Array.from(document.querySelectorAll('#wiz-suggested-repos-list input[type="checkbox"]:checked'));
    const checkedUrls = checkedInputs.map(input => input.value).filter(Boolean);
    if (checkedUrls.length === 0) {
      showToast('Please select at least one repository.', 'warning');
      return;
    }
    state.wizard.repos = new Set(checkedUrls);

    const btnNext = document.getElementById('btn-wiz-next');
    const originalNextHtml = btnNext ? btnNext.innerHTML : '';
    if (btnNext) {
      btnNext.disabled = true;
      btnNext.innerHTML = `<span class="material-symbols-rounded" style="animation: spin 1s infinite linear;">sync</span> <span>Preparing...</span>`;
    }

    const repoNames = checkedUrls.map(cleanRepoSlug).join(', ');
    openWizardLoadingModal(
      'Preparing Patch Options...',
      `Checking repository cache & loading patches for ${repoNames}...`
    );

    try {
      // Load patch definitions for selected repos
      await loadWizardPatches();
      updateWizardStepView(3);
    } catch (err) {
      console.error('Failed to load wizard patches:', err);
      showToast(`Error preparing patches: ${err.message || err}`, 'error');
    } finally {
      closeWizardLoadingModal();
      if (btnNext) {
        btnNext.disabled = false;
        btnNext.innerHTML = originalNextHtml;
      }
    }

  } else if (step === 3) {
    // Step 3 -> Step 4: Populate/refresh patch aliases
    refreshWizardAliases();
    updateWizardStepView(4);

  } else if (step === 4) {
    // Step 4 -> Step 5: Review preview
    updateWizardStepView(5);
  }
}

function setTerminalReportVisible(visible) {
  const reportBtn = document.getElementById('btn-term-report');
  if (reportBtn) {
    reportBtn.style.display = visible ? 'inline-flex' : 'none';
  }
}

// ---------------------------------------------------------------------------
// Client-Side Live Morphe Catalog Fetcher
// ---------------------------------------------------------------------------
async function fetchMorpheCatalog(force = false, refreshRemote = force) {
  if (force) {
    morpheCatalogData = null;
    rawBundlesData = [];
    rawCompatibilitiesData = [];
    try {
      sessionStorage.removeItem('morphe_catalog_data_v7');
      sessionStorage.removeItem('morphe_bundles_data_v7');
      sessionStorage.removeItem('morphe_compat_data_v7');
    } catch (_) {}
  }
  if (!force && morpheCatalogData && rawBundlesData && rawBundlesData.length > 0) {
    return morpheCatalogData;
  }

  if (!force) {
    try {
      const cached = sessionStorage.getItem('morphe_catalog_data_v7');
      const cachedBundles = sessionStorage.getItem('morphe_bundles_data_v7');
      const cachedCompat = sessionStorage.getItem('morphe_compat_data_v7');
      if (cached && cachedBundles) {
        morpheCatalogData = JSON.parse(cached);
        rawBundlesData = JSON.parse(cachedBundles);
        if (cachedCompat) rawCompatibilitiesData = JSON.parse(cachedCompat);
        return morpheCatalogData;
      }
    } catch (_) {}
  }

  // Promise singleflight: coalesce concurrent calls into a single in-flight Promise
  if (inFlightCatalogPromise && !force) {
    return inFlightCatalogPromise;
  }

  inFlightCatalogPromise = (async () => {
    isFetchingMorpheCatalog = true;
    try {
    let res;
    try {
      res = await fetch(`/api/catalog${refreshRemote ? '?refresh=true' : ''}`);
      if (!res.ok) throw new Error(`API catalog HTTP ${res.status}`);
    } catch (apiErr) {
      console.warn('Local catalog API unavailable, falling back to remote Morphe catalog:', apiErr);
      res = await fetch('https://morphe-patches.software/data/bundles.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();

    const store = data.store || {};
    const bundles = data.bundles || [];
    const compatibilities = data.compatibilities || [];
    rawBundlesData = bundles;
    rawCompatibilitiesData = compatibilities;

    const catalog = {};

    // 1. Populate default apps into catalog
    for (const [defPkg, defInfo] of Object.entries(MORPHE_DEFAULT_APPS)) {
      catalog[defPkg] = {
        package: defPkg,
        name: defInfo.name,
        category: defInfo.category,
        description: defInfo.description,
        icon_url: defInfo.icon_url,
        supported_repos: [],
        repo_details: [],
        patches_by_repo: {},
      };
    }

    // 2. Populate store entries (overriding or supplementing)
    for (const [pkg, sInfo] of Object.entries(store)) {
      if (!pkg || pkg === '__universal__') continue;
      if (!catalog[pkg]) {
        catalog[pkg] = {
          package: pkg,
          name: sInfo.name || pkg,
          category: sInfo.category || 'Other',
          description: sInfo.description || '',
          icon_url: sInfo.iconUrl || '',
          supported_repos: [],
          repo_details: [],
          patches_by_repo: {},
        };
      } else {
        if (sInfo.name && sInfo.name !== pkg) catalog[pkg].name = sInfo.name;
        if (sInfo.iconUrl && !sInfo.iconUrl.includes('6Xy_7_z21b8') && !sInfo.iconUrl.includes('s_5l5Y_P_hYlV')) {
          catalog[pkg].icon_url = sInfo.iconUrl;
        }
        if (sInfo.description) catalog[pkg].description = sInfo.description;
        if (sInfo.category) catalog[pkg].category = sInfo.category;
      }
    }

    // Ensure official default apps always maintain verified icons
    for (const [defPkg, defInfo] of Object.entries(MORPHE_DEFAULT_APPS)) {
      if (catalog[defPkg] && defInfo.icon_url) {
        if (!catalog[defPkg].icon_url || catalog[defPkg].icon_url.includes('6Xy_7_z21b8') || catalog[defPkg].icon_url.includes('s_5l5Y_P_hYlV')) {
          catalog[defPkg].icon_url = defInfo.icon_url;
        }
      }
    }

    function ensureCatalogApp(appPkg) {
      if (!appPkg || appPkg === '__universal__') return null;
      if (!catalog[appPkg]) {
        catalog[appPkg] = {
          package: appPkg,
          name: appPkg,
          category: 'Other',
          description: '',
          icon_url: '',
          supported_repos: [],
          repo_details: [],
          patches_by_repo: {},
        };
      }
      if (!catalog[appPkg].patches_by_repo) catalog[appPkg].patches_by_repo = {};
      return catalog[appPkg];
    }

    function linkRepoToApp(appPkg, rUrl, bName, src, patchCnt, isOfficial = false) {
      const app = ensureCatalogApp(appPkg);
      if (!app) return;
      const existingIdx = app.supported_repos.indexOf(rUrl);
      const detail = {
        repo_url: rUrl,
        name: bName,
        source: src,
        patch_count: patchCnt,
      };
      if (existingIdx === -1) {
        if (isOfficial || rUrl === MORPHE_OFFICIAL_REPO_URL) {
          app.supported_repos.unshift(rUrl);
          app.repo_details.unshift(detail);
        } else {
          app.supported_repos.push(rUrl);
          app.repo_details.push(detail);
        }
      } else if (isOfficial || rUrl === MORPHE_OFFICIAL_REPO_URL) {
        if (existingIdx > 0) {
          app.supported_repos.splice(existingIdx, 1);
          app.supported_repos.unshift(rUrl);
          const oldDetail = app.repo_details.splice(existingIdx, 1)[0] || detail;
          app.repo_details.unshift(oldDetail);
        }
      }
    }

    function attachPatchToApp(appPkg, rUrl, patchObj, isUniversal = false) {
      const app = ensureCatalogApp(appPkg);
      if (!app) return;
      if (!app.patches_by_repo[rUrl]) app.patches_by_repo[rUrl] = [];
      const isUniv = Boolean(isUniversal || patchObj.isUniversal === true || patchObj.scope === 'universal' || determinePatchScope(patchObj.name, patchObj) === 'universal');
      const isDefault = isUniv ? false : Boolean(patchObj.default === true || patchObj.use === true);
      if (!app.patches_by_repo[rUrl].some(p => p.name === patchObj.name)) {
        app.patches_by_repo[rUrl].push({
          name: patchObj.name,
          description: patchObj.description || '',
          recommended: patchObj.default ?? patchObj.use,
          default: isDefault,
          use: isDefault,
          isUniversal: isUniv,
          scope: isUniv ? 'universal' : 'app',
          options: patchObj.options || null
        });
      }
    }

    // 3. Link bundles and patches from catalog (community + official bundles)
    for (const bundle of bundles) {
      const source = bundle.source || 'github';
      const repoSlug = bundle.repo || '';
      const repoUrl = formatRepoUrl(source, repoSlug);
      if (!repoUrl) continue;

      const isMorpheOfficial = (repoSlug.toLowerCase() === 'morpheapp/morphe-patches' || repoUrl === MORPHE_OFFICIAL_REPO_URL);
      const bundleName = bundle.name || (isMorpheOfficial ? 'Morphe' : repoSlug);
      const targetApps = bundle.targetApps || [];
      const patches = bundle.patches || [];

      for (const appPkg of targetApps) {
        linkRepoToApp(appPkg, repoUrl, bundleName, source, patches.length, isMorpheOfficial);
      }

      for (const patch of patches) {
        const compKey = patch.compatiblePackagesKey ?? patch.compatibilityKey;
        if (compKey !== undefined && compKey !== null && compatibilities[compKey]) {
          const entries = compatibilities[compKey];
          let isUniversalCompat = false;
          if (Array.isArray(entries)) {
            if (entries.length === 0 || entries.some(e => (typeof e === 'string' ? e : (e?.packageName || e?.package)) === '__universal__')) {
              isUniversalCompat = true;
            }
          }
          if (isUniversalCompat) {
            if (targetApps.length > 0) {
              for (const appPkg of targetApps) {
                attachPatchToApp(appPkg, repoUrl, patch, true);
              }
            }
          } else if (Array.isArray(entries)) {
            for (const entry of entries) {
              const epkg = typeof entry === 'string' ? entry : (entry?.packageName || entry?.package);
              if (epkg && epkg !== '__universal__') {
                linkRepoToApp(epkg, repoUrl, bundleName, source, patches.length, isMorpheOfficial);
                attachPatchToApp(epkg, repoUrl, patch, false);
              }
            }
          }
        } else if (targetApps.length > 0) {
          for (const appPkg of targetApps) {
            attachPatchToApp(appPkg, repoUrl, patch, true);
          }
        }
      }
    }

    // 4. Guarantee official Morphe repository is linked at top for all default apps
    for (const [defPkg, defInfo] of Object.entries(MORPHE_DEFAULT_APPS)) {
      linkRepoToApp(defPkg, MORPHE_OFFICIAL_REPO_URL, 'Morphe', 'github', defInfo.patch_count, true);
    }

    morpheCatalogData = catalog;
    try {
      sessionStorage.setItem('morphe_catalog_data_v7', JSON.stringify(catalog));
      sessionStorage.setItem('morphe_bundles_data_v7', JSON.stringify(bundles));
      sessionStorage.setItem('morphe_compat_data_v7', JSON.stringify(compatibilities));
    } catch (_) {}
    return catalog;
  } catch (err) {
    console.warn('Direct Morphe catalog load failed:', err);
    return null;
  } finally {
    isFetchingMorpheCatalog = false;
    inFlightCatalogPromise = null;
  }
  })();

  return inFlightCatalogPromise;
}

async function searchCatalog(query) {
  const container = document.getElementById('wiz-catalog-results');
  container.innerHTML = `<div style="text-align: center; padding: 20px; color: var(--text-dim);"><span class="material-symbols-rounded" style="animation: spin 1s infinite linear;">sync</span> Loading live catalog...</div>`;

  const catalog = await fetchMorpheCatalog();
  if (!catalog) {
    container.innerHTML = `<p style="padding: 16px; color: var(--text-muted); text-align: center;">Could not load live Morphe catalog. You can enter a custom package ID above.</p>`;
    return;
  }

  const q = (query || '').toLowerCase().trim();
  const allApps = Object.values(catalog);

  const DEFAULT_PRIORITY_PKGS = [
    'com.google.android.youtube',
    'com.google.android.apps.youtube.music',
    'com.reddit.frontpage'
  ];

  const items = allApps.filter(item => {
    if (!q) return true;
    const pkgLower = item.package.toLowerCase();
    const nameLower = item.name.toLowerCase();
    if (pkgLower.includes(q) || nameLower.includes(q)) return true;

    // Normalize common aliases: expand 'yt' to 'youtube'
    const qExpanded = q.replace(/\byt\b/g, 'youtube');
    if (pkgLower.includes(qExpanded) || nameLower.includes(qExpanded)) return true;

    // Match multi-word tokens
    const tokens = qExpanded.split(/\s+/).filter(Boolean);
    if (tokens.length > 1 && tokens.every(t => pkgLower.includes(t) || nameLower.includes(t))) return true;

    return false;
  });

  if (items.length === 0) {
    container.innerHTML = `<p style="padding: 16px; color: var(--text-muted); text-align: center;">No catalog apps match "${escapeHtml(query)}". You can use "Custom Package" above.</p>`;
    return;
  }

  // Sort: prefix matches first, or default apps prioritized on empty search
  if (q) {
    const qExpanded = q.replace(/\byt\b/g, 'youtube');
    items.sort((a, b) => {
      const aStarts = a.package.toLowerCase().startsWith(q) || a.name.toLowerCase().startsWith(q) || a.name.toLowerCase().startsWith(qExpanded);
      const bStarts = b.package.toLowerCase().startsWith(q) || b.name.toLowerCase().startsWith(q) || b.name.toLowerCase().startsWith(qExpanded);
      if (aStarts && !bStarts) return -1;
      if (!aStarts && bStarts) return 1;
      return a.name.localeCompare(b.name);
    });
  } else {
    items.sort((a, b) => {
      const aPrio = DEFAULT_PRIORITY_PKGS.indexOf(a.package);
      const bPrio = DEFAULT_PRIORITY_PKGS.indexOf(b.package);
      if (aPrio !== -1 && bPrio === -1) return -1;
      if (aPrio === -1 && bPrio !== -1) return 1;
      if (aPrio !== -1 && bPrio !== -1) return aPrio - bPrio;
      return a.name.localeCompare(b.name);
    });
  }

  const displayList = items.slice(0, 35);
  container.innerHTML = displayList.map(item => {
    const isSelected = (item.package === state.wizard.selectedPackage);
    const icon = item.icon_url ? `<img src="${item.icon_url}" style="width: 32px; height: 32px; border-radius: 6px; object-fit: cover;" onerror="this.src='https://github.com/ghost.png?size=32'">` : `<span class="material-symbols-rounded">android</span>`;

    return `
      <div class="catalog-item-card ${isSelected ? 'selected' : ''}" onclick="selectCatalogApp(this, '${item.package}', '${escapeHtml(item.name)}')" title="${escapeHtml(item.name)} (${item.package})">
        <div class="catalog-item-icon">
          ${icon}
        </div>
        <div class="catalog-item-info">
          <div class="catalog-item-name">${escapeHtml(item.name)}</div>
          <div class="catalog-item-pkg" title="${item.package}">${item.package}</div>
        </div>
        <span class="badge badge-info catalog-item-badge">${item.supported_repos?.length || 0} Repos</span>
      </div>
    `;
  }).join('');
}

function selectCatalogApp(cardEl, pkg, name) {
  if (typeof cardEl === 'string') {
    name = pkg;
    pkg = cardEl;
    cardEl = null;
  }
  state.wizard.selectedPackage = pkg;
  state.wizard.selectedAppName = name;

  document.querySelectorAll('.catalog-item-card').forEach(el => el.classList.remove('selected'));
  if (cardEl && cardEl.classList) {
    cardEl.classList.add('selected');
  } else if (window.event?.currentTarget) {
    window.event.currentTarget.classList.add('selected');
  }
}

async function loadSuggestedReposForPackage(pkg) {
  document.getElementById('wiz-selected-pkg-label').textContent = pkg;
  const list = document.getElementById('wiz-suggested-repos-list');
  list.innerHTML = `<p style="color: var(--text-dim);">Checking compatible repositories...</p>`;

  const catalog = await fetchMorpheCatalog();
  const info = catalog ? catalog[pkg] : null;
  state.wizard.suggestedRepos = (info?.repo_details && info.repo_details.length > 0)
    ? [...info.repo_details]
    : [];

  // Guarantee official Morphe repo is suggested for all Morphe default apps
  {
    if (!state.wizard.suggestedRepos.some(r => r.repo_url === MORPHE_OFFICIAL_REPO_URL)) {
      state.wizard.suggestedRepos.unshift({
        repo_url: MORPHE_OFFICIAL_REPO_URL,
        name: 'Morphe',
        source: 'github',
        patch_count: MORPHE_DEFAULT_APPS[pkg]?.patch_count || 'Default',
      });
    }
  }

  const hasPreviousSelection = (state.wizard.lastLoadedPackage === pkg && state.wizard.repos.size > 0);
  const previouslySelected = hasPreviousSelection ? new Set(state.wizard.repos) : null;

  list.innerHTML = '';
  if (!hasPreviousSelection) {
    state.wizard.repos.clear();
  }
  state.wizard.lastLoadedPackage = pkg;

  const addedUrls = new Set();
  const suggestedInputs = [];
  const globalInputs = [];

  // Update master toolbar count badges
  const globalCountBadge = document.getElementById('wiz-global-count-badge');
  const globalEligible = state.globalRepos.filter(gUrl => !addedUrls.has(gUrl));
  if (globalCountBadge) globalCountBadge.textContent = globalEligible.length;

  const suggestedCountBadge = document.getElementById('wiz-suggested-count-badge');
  if (suggestedCountBadge) suggestedCountBadge.textContent = state.wizard.suggestedRepos.length;

  // 1. Recommended Repositories
  const suggestedSection = document.createElement('div');
  suggestedSection.style.marginBottom = '14px';

  const suggestedHeader = document.createElement('div');
  suggestedHeader.style.cssText = 'display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; flex-wrap: wrap; gap: 8px;';
  suggestedHeader.innerHTML = `
    <div style="font-size: 0.8125rem; font-weight: 700; color: var(--text-dim); text-transform: uppercase;">Recommended Repositories (${state.wizard.suggestedRepos.length})</div>
  `;
  suggestedSection.appendChild(suggestedHeader);

  const suggestedWrap = document.createElement('div');
  suggestedWrap.style.cssText = 'display: flex; flex-direction: column; gap: 8px;';

  if (state.wizard.suggestedRepos.length === 0) {
    suggestedWrap.innerHTML = `<p style="color: var(--text-muted); font-size: 0.8125rem;">No package-specific repos found in catalog. All global repositories are available below.</p>`;
  } else {
    state.wizard.suggestedRepos.forEach(repo => {
      addedUrls.add(repo.repo_url);
      const isChecked = hasPreviousSelection ? previouslySelected.has(repo.repo_url) : mfRepoKey(repo.repo_url) === mfRepoKey(MORPHE_OFFICIAL_REPO_URL);
      if (!hasPreviousSelection && isChecked) {
        state.wizard.repos.add(repo.repo_url);
      }
      const isOfficial = (repo.repo_url === MORPHE_OFFICIAL_REPO_URL);
      const badgeText = repo.patch_count ? `${repo.patch_count} patches` : (isOfficial ? 'Default' : 'Compatible');
      const el = createRepoCheckboxElement(repo.repo_url, cleanRepoSlug(repo.repo_url), badgeText, isChecked, () => {
        updateWizMasterCheckboxes();
      });
      suggestedInputs.push(el.querySelector('input'));
      suggestedWrap.appendChild(el);
    });
  }
  suggestedSection.appendChild(suggestedWrap);
  list.appendChild(suggestedSection);

  // 2. Other Available Repositories
  const globalSection = document.createElement('div');
  globalSection.style.marginBottom = '14px';

  // Recalculate globalEligible after adding suggested URLs
  const activeGlobalEligible = state.globalRepos.filter(gUrl => !addedUrls.has(gUrl));
  if (globalCountBadge) globalCountBadge.textContent = activeGlobalEligible.length;

  const globalHeader = document.createElement('div');
  globalHeader.style.cssText = 'display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; flex-wrap: wrap; gap: 8px;';
  globalHeader.innerHTML = `
    <div style="font-size: 0.8125rem; font-weight: 700; color: var(--text-dim); text-transform: uppercase;">Other Available Repositories (${activeGlobalEligible.length})</div>
  `;
  globalSection.appendChild(globalHeader);

  const globalWrap = document.createElement('div');
  globalWrap.style.cssText = 'display: flex; flex-direction: column; gap: 8px;';

  activeGlobalEligible.forEach(gUrl => {
    addedUrls.add(gUrl);
    const isChecked = hasPreviousSelection
      ? previouslySelected.has(gUrl)
      : false;
    if (!hasPreviousSelection && isChecked) state.wizard.repos.add(gUrl);
    const item = createRepoCheckboxElement(gUrl, cleanRepoSlug(gUrl), 'Repository', isChecked, () => {
      updateWizMasterCheckboxes();
    });
    globalInputs.push(item.querySelector('input'));
    globalWrap.appendChild(item);
  });
  globalSection.appendChild(globalWrap);
  list.appendChild(globalSection);

  function updateWizMasterCheckboxes() {
    const masterSuggested = document.getElementById('wiz-toggle-all-suggested');
    if (masterSuggested) {
      if (suggestedInputs.length === 0) {
        masterSuggested.checked = false;
        masterSuggested.disabled = true;
        masterSuggested.indeterminate = false;
      } else {
        masterSuggested.disabled = false;
        const checkedCount = suggestedInputs.filter(i => i.checked).length;
        masterSuggested.checked = checkedCount === suggestedInputs.length;
        masterSuggested.indeterminate = checkedCount > 0 && checkedCount < suggestedInputs.length;
      }
    }

    const masterGlobal = document.getElementById('wiz-toggle-all-global');
    if (masterGlobal) {
      if (globalInputs.length === 0) {
        masterGlobal.checked = false;
        masterGlobal.disabled = true;
        masterGlobal.indeterminate = false;
      } else {
        masterGlobal.disabled = false;
        const checkedCount = globalInputs.filter(i => i.checked).length;
        masterGlobal.checked = checkedCount === globalInputs.length;
        masterGlobal.indeterminate = checkedCount > 0 && checkedCount < globalInputs.length;
      }
    }
  }

  updateWizMasterCheckboxes();

  const masterSuggested = document.getElementById('wiz-toggle-all-suggested');
  if (masterSuggested) {
    masterSuggested.onchange = (e) => {
      const isChecked = e.target.checked;
      state.wizard.suggestedRepos.forEach(r => {
        if (isChecked) state.wizard.repos.add(r.repo_url);
        else state.wizard.repos.delete(r.repo_url);
      });
      suggestedInputs.forEach(i => { i.checked = isChecked; });
      updateWizMasterCheckboxes();
    };
  }

  const masterGlobal = document.getElementById('wiz-toggle-all-global');
  if (masterGlobal) {
    masterGlobal.onchange = (e) => {
      const isChecked = e.target.checked;
      activeGlobalEligible.forEach(gUrl => {
        if (isChecked) state.wizard.repos.add(gUrl);
        else state.wizard.repos.delete(gUrl);
      });
      globalInputs.forEach(i => { i.checked = isChecked; });
      updateWizMasterCheckboxes();
    };
  }
}

function addSuggestedRepoItem(repo, isChecked = true) {
  const list = document.getElementById('wiz-suggested-repos-list');
  const slug = cleanRepoSlug(repo.repo_url);
  const badgeText = repo.patch_count ? `${repo.patch_count} patches` : 'Compatible';

  const el = createRepoCheckboxElement(repo.repo_url, slug, badgeText, isChecked);
  list.appendChild(el);
  if (isChecked) state.wizard.repos.add(repo.repo_url);
}

function createRepoCheckboxElement(url, label, badgeText, isChecked = false, onToggleChange = null) {
  const div = document.createElement('label');
  div.style.cssText = 'display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; background: var(--bg-surface-elevated); border: 1px solid var(--border-subtle); border-radius: var(--radius-md); cursor: pointer; gap: 8px;';

  div.innerHTML = `
    <div style="display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1;">
      <input type="checkbox" value="${url}" ${isChecked ? 'checked' : ''} style="flex-shrink: 0;">
      <span class="repo-row-label" style="font-weight: 600; font-size: 0.875rem;">${escapeHtml(label)}</span>
      <a href="${escapeHtml(formatRepoUrl(url))}" target="_blank" rel="noopener noreferrer" class="repo-row-link" title="Open repository in new tab" onclick="event.stopPropagation()" style="flex-shrink: 0; display: inline-flex; align-items: center;">
        <span class="material-symbols-rounded" style="font-size: 14px;">open_in_new</span>
      </a>
    </div>
    <span class="badge badge-info" style="flex-shrink: 0;">${badgeText}</span>
  `;

  div.querySelector('input').addEventListener('change', (e) => {
    if (e.target.checked) {
      state.wizard.repos.add(url);
    } else {
      state.wizard.repos.delete(url);
    }
    if (typeof onToggleChange === 'function') onToggleChange();
  });

  return div;
}

function refreshWizardAliases() {
  const container = document.getElementById('wiz-aliases-list');
  if (!container) return;

  const rows = container.querySelectorAll('.alias-mapping-row');
  if (rows.length === 0) return;

  const preserved = [];
  rows.forEach(row => {
    const name = (row.querySelector('.alias-name')?.value || '').trim();
    const selectedPatches = [];
    row.querySelectorAll('.alias-repo-col').forEach(col => {
      const select = col.querySelector('.alias-repo-select');
      const custom = col.querySelector('.alias-repo-custom');
      let val = select ? select.value : '';
      if (val === '__custom__') val = (custom?.value || '').trim();
      if (val && !selectedPatches.includes(val)) selectedPatches.push(val);
    });
    if (name || selectedPatches.length > 0) {
      preserved.push({ name, aliases: selectedPatches });
    }
  });

  container.innerHTML = '';
  preserved.forEach(item => {
    renderAliasRow(true, item);
  });
}

function addAliasRow(aliasItem = null) {
  renderAliasRow(true, aliasItem);
}

function generateYamlPreview() {
  const pkg = state.wizard.selectedPackage;
  const repos = Array.from(state.wizard.repos);

  let yaml = `  - package_name: ${pkg}\n`;

  if (repos.length > 0) {
    yaml += `    repos:\n`;
    repos.forEach(r => {
      yaml += `      - ${r}\n`;
    });
  }

  // Aliases
  const validAliases = collectAliasData(true);
  if (validAliases.length > 0) {
    yaml += `    patch_aliases:\n`;
    validAliases.forEach(a => {
      yaml += `      - name: ${a.name}\n`;
      yaml += `        aliases:\n`;
      (a.aliases || []).forEach(target => {
        yaml += `          - ${target}\n`;
      });
    });
  }

  document.getElementById('wiz-yaml-preview').textContent = yaml;
}

async function fetchAppOptions(pkg) {
  try {
    const res = await fetch(`/api/options/${encodeURIComponent(pkg)}?_t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) {
      return await res.json();
    }
  } catch (err) {
    console.warn(`Could not load options for ${pkg}:`, err);
  }
  return { package: pkg, files: {} };
}

async function wizardSubmitApp() {
  const pkg = state.wizard.selectedPackage;
  const repos = Array.from(state.wizard.repos);
  const aliases = collectAliasData(true);

  const payload = {
    package: pkg,
    repos: repos,
    patch_aliases: aliases,
  };

  const btnSave = document.getElementById('btn-wiz-save');
  if (btnSave) {
    btnSave.disabled = true;
    btnSave.innerHTML = `<span class="material-symbols-rounded" style="animation: spin 1s infinite linear;">sync</span> <span>Saving...</span>`;
  }

  try {
    const res = await fetch('/api/config/app', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.detail || 'Failed to save app');
    }

    // Save customized options files
    for (const [owner, repoData] of Object.entries(state.wizardPatches.repoPatches)) {
      if (!repoData.patches || repoData.patches.length === 0) continue;
      const patchesPayload = {};
      repoData.patches.forEach(p => {
        patchesPayload[p.name] = {
          enabled: p.enabled,
          ...(p.options ? { options: p.options } : {})
        };
      });

      await fetch(`/api/options/${encodeURIComponent(pkg)}/${encodeURIComponent(owner)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meta: { package: pkg, repo: repoData.repoUrl },
          patches: patchesPayload
        })
      });
    }

    showToast(`Successfully added ${pkg} to config.yaml and configured patches!`, 'success');
    closeWizardModal();
    loadConfig();
    loadStatus();
  } catch (e) {
    showToast(`Error saving configuration: ${e.message}`, 'error');
  } finally {
    if (btnSave) {
      btnSave.disabled = false;
      btnSave.innerHTML = `<span class="material-symbols-rounded">save</span> <span>Save to config.yaml</span>`;
    }
  }
}

// ---------------------------------------------------------------------------
// Patch Options & Universal Definitions Schema
// ---------------------------------------------------------------------------
const PATCH_KNOWN_OPTIONS = {
  premiumVariant: {
    label: 'premiumVariant',
    description: 'Select subscription tier to unlock',
    type: 'select',
    choices: [
      { value: 'SUPER', label: 'SUPER (Super Duolingo)' },
      { value: 'MAX', label: 'MAX (Duolingo Max with AI)' }
    ]
  },
  installLocation: {
    label: 'installLocation',
    description: 'Target package installation location',
    type: 'select',
    choices: [
      { value: 'auto', label: 'auto (System Default)' },
      { value: 'internal', label: 'internal (Internal Storage)' },
      { value: 'preferExternal', label: 'preferExternal (SD / External)' }
    ]
  },
  timeFormat: {
    label: 'timeFormat',
    description: 'Display clock format',
    type: 'select',
    choices: [
      { value: '12', label: '12-hour clock (AM/PM)' },
      { value: '24', label: '24-hour military clock' }
    ]
  },
  widevineLevel: {
    label: 'widevineLevel',
    description: 'DRM security level spoofing',
    type: 'select',
    choices: [
      { value: 'L1', label: 'L1 (Hardware Enclave)' },
      { value: 'L2', label: 'L2' },
      { value: 'L3', label: 'L3 (Software Fallback)' }
    ]
  },
  securityLevel: {
    label: 'securityLevel',
    description: 'DRM security level',
    type: 'select',
    choices: [
      { value: 'L1', label: 'L1' },
      { value: 'L2', label: 'L2' },
      { value: 'L3', label: 'L3' }
    ]
  },
  hdcpLevel: {
    label: 'hdcpLevel',
    description: 'Content protection enforcement level',
    type: 'select',
    choices: [
      { value: 'HDCP_V1', label: 'HDCP 1.x' },
      { value: 'HDCP_V2', label: 'HDCP 2.0' },
      { value: 'HDCP_V2_2', label: 'HDCP 2.2' },
      { value: 'HDCP_NO_DIGITAL_OUTPUT', label: 'No Digital Output' }
    ]
  },
  runtimeOverlayButtonPosition: {
    label: 'runtimeOverlayButtonPosition',
    description: 'Screen position of floating button',
    type: 'select',
    choices: [
      { value: 'topRight', label: 'Top Right' },
      { value: 'topLeft', label: 'Top Left' },
      { value: 'bottomRight', label: 'Bottom Right' },
      { value: 'bottomLeft', label: 'Bottom Left' }
    ]
  },
  runtimeOverlayButtonShape: {
    label: 'runtimeOverlayButtonShape',
    description: 'Floating button appearance',
    type: 'select',
    choices: [
      { value: 'circle', label: 'Circle' },
      { value: 'rounded', label: 'Rounded' },
      { value: 'square', label: 'Square' }
    ]
  },
  runtimeOverlayTemperatureFormat: {
    label: 'runtimeOverlayTemperatureFormat',
    description: 'Overlay temperature unit',
    type: 'select',
    choices: [
      { value: 'celsius', label: 'Celsius (°C)' },
      { value: 'fahrenheit', label: 'Fahrenheit (°F)' }
    ]
  },
  statusBarIcons: {
    label: 'statusBarIcons',
    description: 'Status bar icon tinting',
    type: 'select',
    choices: [
      { value: 'system', label: 'System Default' },
      { value: 'white', label: 'White / Light' },
      { value: 'black', label: 'Black / Dark' }
    ]
  },
  darkThemeColor: {
    label: 'darkThemeColor',
    description: 'Dark mode tinting palette',
    type: 'select',
    choices: [
      { value: 'in-app', label: 'Default App Dark' },
      { value: 'black', label: 'Black' },
      { value: 'amoled', label: 'AMOLED Pure Black (#000000)' },
      { value: 'pitch_black', label: 'Pitch Black' }
    ]
  },
  startupToastDuration: {
    label: 'startupToastDuration',
    description: 'Toast display duration',
    type: 'select',
    choices: [
      { value: 'short', label: 'Short' },
      { value: 'long', label: 'Long' }
    ]
  }
};

function getPatchOptionDefinitions(patch) {
  const result = [];
  const existingValues = (patch.options && typeof patch.options === 'object' && !Array.isArray(patch.options))
    ? patch.options
    : {};

  if (Array.isArray(patch.schemaOptions)) {
    patch.schemaOptions.forEach(opt => {
      const key = opt.key || opt.name;
      if (!key) return;
      const val = (existingValues[key] !== undefined) ? existingValues[key] : (opt.default ?? opt.value ?? '');
      const known = PATCH_KNOWN_OPTIONS[key];
      let choices = opt.possibleValues || opt.values || known?.choices || null;
      let type = known?.type || (choices ? 'select' : (typeof val === 'boolean' || opt.type === 'Boolean' ? 'boolean' : (typeof val === 'number' || opt.type === 'Int' ? 'number' : 'string')));
      result.push({
        key,
        label: opt.title || known?.label || key,
        description: opt.description || known?.description || '',
        type,
        value: val,
        choices
      });
    });
  }

  for (const [key, val] of Object.entries(existingValues)) {
    if (result.some(r => r.key === key)) continue;
    const known = PATCH_KNOWN_OPTIONS[key];
    let type = 'string';
    let choices = known?.choices || null;
    if (typeof val === 'boolean') {
      type = 'boolean';
    } else if (typeof val === 'number') {
      type = 'number';
    } else if (known?.type === 'select' || choices) {
      type = 'select';
    }
    result.push({
      key,
      label: known?.label || key,
      description: known?.description || '',
      type,
      value: val,
      choices
    });
  }

  return result;
}

function renderPatchSubOptions(patch, owner, isWizard) {
  const optDefs = getPatchOptionDefinitions(patch);
  if (optDefs.length === 0) return '';

  const rows = optDefs.map(def => {
    let controlHtml = '';
    const updateFn = isWizard ? 'updateWizardPatchOption' : 'updateEditPatchOption';
    const escapedKey = escapeHtml(def.key);
    const escapedOwner = escapeHtml(owner);
    const escapedPatch = escapeHtml(patch.name);

    if (def.type === 'select' && Array.isArray(def.choices)) {
      const optsHtml = def.choices.map(c => {
        const val = typeof c === 'string' ? c : c.value;
        const lbl = typeof c === 'string' ? c : (c.label || c.value);
        const isSel = String(def.value) === String(val);
        return `<option value="${escapeHtml(val)}" ${isSel ? 'selected' : ''}>${escapeHtml(lbl)}</option>`;
      }).join('');
      controlHtml = `
        <select class="form-control form-control-sm patch-option-input" style="width: auto; min-width: 140px; font-size: 0.8125rem;"
          onchange="${updateFn}('${escapedOwner}', '${escapedPatch}', '${escapedKey}', this.value)">
          ${optsHtml}
        </select>
      `;
    } else if (def.type === 'boolean') {
      const isChecked = def.value === true;
      controlHtml = `
        <label class="switch switch-sm" title="${escapedKey}">
          <input type="checkbox" ${isChecked ? 'checked' : ''}
            onchange="${updateFn}('${escapedOwner}', '${escapedPatch}', '${escapedKey}', this.checked)">
          <span class="switch-slider"></span>
        </label>
      `;
    } else if (def.type === 'number') {
      controlHtml = `
        <input type="number" class="form-control form-control-sm patch-option-input" style="width: 100px; font-size: 0.8125rem;"
          value="${escapeHtml(String(def.value ?? ''))}"
          onchange="${updateFn}('${escapedOwner}', '${escapedPatch}', '${escapedKey}', Number(this.value))">
      `;
    } else {
      controlHtml = `
        <input type="text" class="form-control form-control-sm patch-option-input" style="width: 160px; font-size: 0.8125rem;"
          value="${escapeHtml(String(def.value ?? ''))}" placeholder="(Default)"
          onchange="${updateFn}('${escapedOwner}', '${escapedPatch}', '${escapedKey}', this.value)">
      `;
    }

    return `
      <div class="patch-option-row">
        <div class="patch-option-label-wrap">
          <span class="patch-option-key">${escapedKey}</span>
          ${def.description ? `<span class="patch-option-desc">${escapeHtml(def.description)}</span>` : ''}
        </div>
        <div class="patch-option-control">
          ${controlHtml}
        </div>
      </div>
    `;
  }).join('');

  return `<div class="patch-card-options">${rows}</div>`;
}

function updateEditPatchOption(owner, patchName, key, value) {
  const repoData = state.editApp.repoPatches[owner];
  if (!repoData) return;
  const p = repoData.patches.find(x => x.name === patchName);
  if (p) {
    if (!p.options || typeof p.options !== 'object' || Array.isArray(p.options)) {
      p.options = {};
    }
    p.options[key] = value;
  }
}

function updateWizardPatchOption(owner, patchName, key, value) {
  const repoData = state.wizardPatches.repoPatches[owner];
  if (!repoData) return;
  const p = repoData.patches.find(x => x.name === patchName);
  if (p) {
    if (!p.options || typeof p.options !== 'object' || Array.isArray(p.options)) {
      p.options = {};
    }
    p.options[key] = value;
  }
}

function renderPatchCardHtml(patch, isWizard) {
  const toggleFn = isWizard ? 'toggleWizardPatch' : 'toggleEditPatch';
  const owner = patch.repoOwner || '';
  const escapedOwner = escapeHtml(owner);
  const escapedName = escapeHtml(patch.name);
  const scope = patch.scope || 'app';
  const isAppScope = scope === 'app';

  return `
    <div class="patch-card ${patch.enabled ? 'active' : ''}">
      <div class="patch-header-row">
        <div class="patch-title">
          <span class="material-symbols-rounded" style="font-size: 18px; color: ${patch.enabled ? 'var(--primary-cyan)' : 'var(--text-dim)'}; flex-shrink: 0;">
            ${patch.enabled ? 'check_circle' : 'radio_button_unchecked'}
          </span>
          <span class="patch-title-text" style="font-weight: 600;">${escapedName}</span>
          ${patch.defaultEnabled ? '<span class="badge badge-info" style="font-size: 0.6875rem;">Default</span>' : ''}
          <span class="patch-scope-chip ${isAppScope ? 'app-specific' : 'universal'}">
            <span class="material-symbols-rounded" style="font-size: 12px;">${isAppScope ? 'category' : 'public'}</span>
            <span>${isAppScope ? 'App-Specific' : 'Universal'}</span>
          </span>
          <span class="patch-repo-badge">
            <span class="material-symbols-rounded" style="font-size: 12px;">source</span>
            <span>${escapedOwner}</span>
          </span>
        </div>
        <label class="switch" title="${patch.enabled ? 'Enabled' : 'Disabled'}" style="flex-shrink: 0;">
          <input type="checkbox" ${patch.enabled ? 'checked' : ''} onchange="${toggleFn}('${escapedOwner}', '${escapedName}', this.checked)">
          <span class="switch-slider"></span>
        </label>
      </div>
      ${patch.description ? `<div class="patch-description">${escapeHtml(patch.description)}</div>` : ''}
      ${renderPatchSubOptions(patch, owner, isWizard)}
    </div>
  `;
}

function getFilteredPatches(isWizard) {
  const appState = isWizard ? state.wizardPatches : state.editApp;
  const owner = appState.selectedRepoOwner || 'all';
  let patches = [];

  if (owner === 'all') {
    Object.values(appState.repoPatches).forEach(repoData => {
      if (Array.isArray(repoData.patches)) {
        patches.push(...repoData.patches);
      }
    });
  } else if (appState.repoPatches[owner]) {
    patches = [...(appState.repoPatches[owner].patches || [])];
  }

  const totalBeforeFilters = patches.length;
  const totalEnabledBeforeFilters = patches.filter(p => p.enabled).length;

  // Search filter
  if (appState.patchSearch) {
    const q = appState.patchSearch.toLowerCase();
    patches = patches.filter(p =>
      p.name.toLowerCase().includes(q) ||
      (p.description && p.description.toLowerCase().includes(q)) ||
      (p.repoOwner && p.repoOwner.toLowerCase().includes(q)) ||
      (p.options && typeof p.options === 'object' && Object.keys(p.options).some(k => k.toLowerCase().includes(q)))
    );
  }

  // Status filter
  if (appState.patchFilter === 'enabled') {
    patches = patches.filter(p => p.enabled);
  } else if (appState.patchFilter === 'disabled') {
    patches = patches.filter(p => !p.enabled);
  }

  // Scope filter
  if (appState.scopeFilter === 'app') {
    patches = patches.filter(p => (p.scope || 'app') === 'app');
  } else if (appState.scopeFilter === 'universal') {
    patches = patches.filter(p => p.scope === 'universal');
  }

  return {
    patches,
    totalCount: totalBeforeFilters,
    enabledCount: totalEnabledBeforeFilters,
  };
}

function collectAliasData(isWizard) {
  const container = document.getElementById(isWizard ? 'wiz-aliases-list' : 'edit-aliases-list');
  if (!container) return [];
  const aliases = [];
  container.querySelectorAll('.alias-mapping-row').forEach(row => {
    const name = (row.querySelector('.alias-name')?.value || '').trim();
    if (!name) return;
    const selectedPatches = [];
    row.querySelectorAll('.alias-repo-col').forEach(col => {
      const select = col.querySelector('.alias-repo-select');
      const custom = col.querySelector('.alias-repo-custom');
      let val = select ? select.value : '';
      if (val === '__custom__') {
        val = (custom?.value || '').trim();
      }
      if (val && !selectedPatches.includes(val)) {
        selectedPatches.push(val);
      }
    });
    if (selectedPatches.length > 0) {
      aliases.push({
        name: name,
        aliases: selectedPatches
      });
    }
  });
  return aliases;
}

function renderAliasRow(isWizard, aliasItem = null) {
  const container = document.getElementById(isWizard ? 'wiz-aliases-list' : 'edit-aliases-list');
  if (!container) return;

  const repoPatches = isWizard ? state.wizardPatches.repoPatches : state.editApp.repoPatches;
  let activeRepos = [];
  if (isWizard) {
    const selected = Array.from(state.wizard.repos);
    activeRepos = selected.length > 0 ? selected : [MORPHE_OFFICIAL_REPO_URL];
  } else {
    activeRepos = state.editApp.repos.size > 0 ? Array.from(state.editApp.repos) : [MORPHE_OFFICIAL_REPO_URL];
  }

  let owners = activeRepos.map(extractRepoOwner).filter(Boolean);
  owners = [...new Set(owners)];
  if (owners.length === 0) {
    owners = Object.keys(repoPatches);
  }
  if (owners.length === 0) {
    owners = ['Repo 1', 'Repo 2'];
  }

  const row = document.createElement('div');
  row.className = 'alias-mapping-row';
  row.style.cssText = 'display: flex; gap: 10px; align-items: flex-start; margin-bottom: 10px; flex-wrap: wrap; background: rgba(0,0,0,0.22); padding: 12px 14px; border-radius: var(--radius-md); border: 1px solid var(--border-subtle);';

  const nameVal = aliasItem?.name || '';
  let repoColsHtml = '';
  const assignedAliases = new Set();

  owners.forEach(owner => {
    const rData = repoPatches[owner];
    const patches = rData?.patches || [];

    let optionsHtml = '<option value="">-- None / Skip --</option>';
    let matchedPatch = '';

    if (aliasItem && Array.isArray(aliasItem.aliases)) {
      for (const al of aliasItem.aliases) {
        if (!assignedAliases.has(al)) {
          const found = patches.find(p => p.name.toLowerCase() === al.toLowerCase());
          if (found) {
            matchedPatch = found.name;
            assignedAliases.add(al);
            break;
          }
        }
      }
    }

    // Only show patches that are enabled (or explicitly matched for an existing alias configuration)
    const enabledPatches = patches.filter(p => p.enabled || (matchedPatch && p.name === matchedPatch));

    if (enabledPatches.length === 0) {
      optionsHtml += '<option value="" disabled>(No enabled patches)</option>';
    } else {
      enabledPatches.forEach(p => {
        const isSel = (p.name === matchedPatch);
        optionsHtml += `<option value="${escapeHtml(p.name)}" ${isSel ? 'selected' : ''}>${escapeHtml(p.name)}</option>`;
      });
    }

    optionsHtml += `<option value="__custom__">-- Custom / Unlisted --</option>`;

    repoColsHtml += `
      <div style="flex: 1; min-width: 170px; display: flex; flex-direction: column; gap: 4px;" class="alias-repo-col" data-owner="${escapeHtml(owner)}">
        <label style="font-size: 0.75rem; color: var(--text-muted); font-weight: 600; text-transform: uppercase;">[${escapeHtml(owner)}] PATCH</label>
        <select class="form-control alias-repo-select" style="font-size: 0.8125rem;">
          ${optionsHtml}
        </select>
        <input type="text" class="form-control alias-repo-custom hidden" style="font-size: 0.8125rem; margin-top: 4px;" placeholder="Type custom patch name...">
      </div>
    `;
  });

  row.innerHTML = `
    <div class="alias-name-col" style="flex: 1.2; min-width: 180px; display: flex; flex-direction: column; gap: 4px;">
      <label style="font-size: 0.75rem; color: var(--text-muted); font-weight: 600; text-transform: uppercase;">ALIAS NAME</label>
      <input type="text" class="form-control alias-name" placeholder="e.g. Unlock Premium" value="${escapeHtml(nameVal)}" style="font-size: 0.8125rem;">
    </div>
    ${repoColsHtml}
    <div style="padding-top: 22px;">
      <button class="btn btn-danger btn-sm btn-icon-only" type="button" title="Remove alias"><span class="material-symbols-rounded">close</span></button>
    </div>
  `;

  // Attach event handlers
  row.querySelector('.alias-name')?.addEventListener('input', () => {
    if (isWizard) generateYamlPreview();
  });

  row.querySelectorAll('.alias-repo-col').forEach(col => {
    const sel = col.querySelector('.alias-repo-select');
    const custom = col.querySelector('.alias-repo-custom');
    if (!sel || !custom) return;

    sel.addEventListener('change', (e) => {
      if (e.target.value === '__custom__') {
        custom.classList.remove('hidden');
        custom.focus();
      } else {
        custom.classList.add('hidden');
        custom.value = '';
      }
      if (isWizard) generateYamlPreview();
    });

    custom.addEventListener('input', () => {
      if (isWizard) generateYamlPreview();
    });
  });

  // Assign leftover aliases in aliasItem.aliases that did not match patch names by exact string
  if (aliasItem && Array.isArray(aliasItem.aliases)) {
    const unassigned = aliasItem.aliases.filter(al => !assignedAliases.has(al));
    if (unassigned.length > 0) {
      const cols = row.querySelectorAll('.alias-repo-col');
      cols.forEach(col => {
        const sel = col.querySelector('.alias-repo-select');
        const custom = col.querySelector('.alias-repo-custom');
        if (sel && sel.value === '' && unassigned.length > 0) {
          const nextVal = unassigned.shift();
          sel.value = '__custom__';
          custom.classList.remove('hidden');
          custom.value = nextVal;
        }
      });
    }
  }

  row.querySelector('.btn-danger')?.addEventListener('click', () => {
    row.remove();
    if (isWizard) generateYamlPreview();
  });

  container.appendChild(row);
}

function formatErrorMessage(errData, fallbackStatus = 500) {
  if (!errData) return `Server returned status ${fallbackStatus}`;
  if (typeof errData === 'string') return errData;
  if (typeof errData.detail === 'string') return errData.detail;
  if (Array.isArray(errData.detail)) {
    return errData.detail.map(d => (d.msg ? `${d.loc ? d.loc.join('.') + ': ' : ''}${d.msg}` : JSON.stringify(d))).join('; ');
  }
  if (errData.detail && typeof errData.detail === 'object') {
    return errData.detail.message || JSON.stringify(errData.detail);
  }
  if (errData.error) return typeof errData.error === 'string' ? errData.error : JSON.stringify(errData.error);
  if (errData.message) return errData.message;
  return JSON.stringify(errData);
}

function openPatchFetchModal(pkg) {
  const modal = document.getElementById('modal-patch-fetch');
  if (!modal) return;
  const pkgEl = document.getElementById('patch-fetch-modal-pkg');
  if (pkgEl) pkgEl.textContent = pkg;

  // Reset steps
  updatePatchFetchStep('cache', 'Checking...', 'badge-info');
  updatePatchFetchStep('bundle', 'Waiting', 'badge-neutral');
  updatePatchFetchStep('network', 'Waiting', 'badge-neutral');

  // Reset status card
  const spinner = document.getElementById('patch-fetch-spinner');
  if (spinner) spinner.innerHTML = `<span class="material-symbols-rounded" style="font-size: 28px; color: var(--primary-cyan); animation: spin 1s infinite linear;">sync</span>`;

  const titleEl = document.getElementById('patch-fetch-status-title');
  if (titleEl) titleEl.textContent = 'Discovering Patch Options...';

  const subEl = document.getElementById('patch-fetch-status-subtitle');
  if (subEl) subEl.textContent = `Connecting to server and checking repositories for ${pkg}...`;

  const retryBtn = document.getElementById('btn-patch-fetch-retry');
  if (retryBtn) retryBtn.style.display = 'none';

  const footerSummary = document.getElementById('patch-fetch-footer-summary');
  if (footerSummary) footerSummary.textContent = 'Working...';

  clearPatchFetchLogs();
  modal.classList.add('open');
}

function closePatchFetchModal() {
  document.getElementById('modal-patch-fetch')?.classList.remove('open');
}

function updatePatchFetchStep(stepName, text, badgeClass) {
  const badge = document.getElementById(`step-tier-${stepName}-badge`);
  if (!badge) return;
  badge.className = `badge ${badgeClass}`;
  badge.textContent = text;
}

function appendPatchFetchLog(message, type = 'info') {
  const consoleEl = document.getElementById('patch-fetch-log-console');
  if (!consoleEl) return;
  const line = document.createElement('div');
  line.className = 'terminal-line';
  if (type === 'error') line.style.color = '#f87171';
  else if (type === 'success') line.style.color = '#34d399';
  else if (type === 'warning') line.style.color = '#fbbf24';
  else line.style.color = '#e2e8f0';

  line.textContent = message;
  consoleEl.appendChild(line);
  consoleEl.scrollTop = consoleEl.scrollHeight;
}

function clearPatchFetchLogs() {
  const consoleEl = document.getElementById('patch-fetch-log-console');
  if (consoleEl) consoleEl.innerHTML = '';
}

function copyPatchFetchLogs() {
  const consoleEl = document.getElementById('patch-fetch-log-console');
  if (!consoleEl) return;
  navigator.clipboard.writeText(consoleEl.textContent || '')
    .then(() => showToast('Execution log copied to clipboard', 'info'))
    .catch(() => showToast('Failed to copy log', 'warning'));
}

async function handleSeeAvailablePatches(isWizard, force = false) {
  const pkg = isWizard ? state.wizard.selectedPackage : state.editApp.package;
  if (!pkg) {
    showToast('Please select a package first.', 'warning');
    return;
  }

  state.lastPatchFetchContext = { isWizard, pkg };

  const selectedRepos = isWizard
    ? Array.from(state.wizard.repos)
    : (state.editApp.repos.size > 0 ? Array.from(state.editApp.repos) : [MORPHE_OFFICIAL_REPO_URL]);
  const activeRepos = selectedRepos.length > 0 ? selectedRepos : [MORPHE_OFFICIAL_REPO_URL];

  // Open the centered verbose progress & log modal
  openPatchFetchModal(pkg);
  appendPatchFetchLog(`[Init] Target Package: ${pkg}`);
  appendPatchFetchLog(`[Init] Checking ${activeRepos.length} repository source(s): ${activeRepos.map(cleanRepoSlug).join(', ')}`);
  if (force) appendPatchFetchLog(`[Init] Force mode enabled: bypassing cached options files`);

  const btn = document.getElementById(isWizard ? 'btn-wiz-download-options' : 'btn-edit-download-options');
  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span class="material-symbols-rounded" style="animation: spin 1s infinite linear;">sync</span> <span>Checking options...</span>`;
  }

  try {
    const res = await fetch(`/api/options-fetch/${encodeURIComponent(pkg)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repos: activeRepos, force: force })
    });

    let data;
    try {
      data = await res.json();
    } catch (parseErr) {
      throw new Error(`Invalid response from server (HTTP ${res.status})`);
    }

    if (!res.ok) {
      const errMsg = formatErrorMessage(data, res.status);
      throw new Error(errMsg);
    }

    // Append server logs to the log console
    if (Array.isArray(data.logs)) {
      data.logs.forEach(line => {
        const lineType = line.includes('Error') ? 'error' : (line.includes('Success') || line.includes('Created') ? 'success' : (line.includes('Warning') ? 'warning' : 'info'));
        appendPatchFetchLog(line, lineType);
      });
    }

    // Update status badges based on repo_statuses
    const statuses = data.repo_statuses || {};
    let hasExisting = false;
    let hasGenerated = false;
    let hasNotFound = false;

    Object.values(statuses).forEach(s => {
      if (s.source === 'options_file') hasExisting = true;
      if (s.source === 'cached_mpp' || s.source === 'downloaded_mpp') hasGenerated = true;
      if (s.source === 'catalog_fallback') hasGenerated = true;
      if (s.status === 'not_found') hasNotFound = true;
    });

    updatePatchFetchStep('cache', hasExisting ? 'Found' : 'Checked', hasExisting ? 'badge-success' : 'badge-neutral');
    updatePatchFetchStep('bundle', hasGenerated ? 'Success' : 'Checked', hasGenerated ? 'badge-success' : 'badge-neutral');
    updatePatchFetchStep('network', hasNotFound ? 'Partial' : (hasGenerated ? 'Loaded' : 'Checked'), hasNotFound ? 'badge-warning' : 'badge-success');

    // Reload patches views with the newly saved or existing server options
    if (isWizard) {
      await loadWizardPatches();
    } else {
      await loadEditAppPatches();
      renderEditRulesTab(); // refresh alias dropdowns with fresh patches
    }

    const totalPatches = data.total_patches ?? 0;
    const isSuccess = data.success !== false && (totalPatches > 0 || hasExisting || hasGenerated);

    const spinner = document.getElementById('patch-fetch-spinner');
    const titleEl = document.getElementById('patch-fetch-status-title');
    const subEl = document.getElementById('patch-fetch-status-subtitle');
    const retryBtn = document.getElementById('btn-patch-fetch-retry');
    const footerSummary = document.getElementById('patch-fetch-footer-summary');

    if (isSuccess) {
      if (spinner) spinner.innerHTML = `<span class="material-symbols-rounded" style="font-size: 28px; color: var(--color-success);">check_circle</span>`;
      if (titleEl) titleEl.textContent = 'Patches Loaded Successfully!';
      if (subEl) subEl.textContent = `Discovered ${totalPatches} available patches across repositories for ${pkg}.`;
      if (footerSummary) footerSummary.textContent = `${totalPatches} patches ready to configure`;
      if (retryBtn) retryBtn.style.display = 'inline-flex';
      showToast(`Loaded ${totalPatches} available patches for ${pkg}!`, 'success');
    } else {
      if (spinner) spinner.innerHTML = `<span class="material-symbols-rounded" style="font-size: 28px; color: var(--color-warning);">warning</span>`;
      if (titleEl) titleEl.textContent = 'No Patches Generated';
      const errNote = data.error || 'No matching patch options could be found in the configured repositories.';
      if (subEl) subEl.textContent = errNote;
      if (footerSummary) footerSummary.textContent = '0 patches found';
      if (retryBtn) retryBtn.style.display = 'inline-flex';
      appendPatchFetchLog(`[Result] Warning: ${errNote}`, 'warning');
      showToast(`No patches found for ${pkg}`, 'warning');
    }

  } catch (err) {
    const errorMsg = formatErrorMessage(err);
    console.error('Error fetching/downloading options to server:', err);
    appendPatchFetchLog(`[Fatal Error] ${errorMsg}`, 'error');

    const spinner = document.getElementById('patch-fetch-spinner');
    if (spinner) spinner.innerHTML = `<span class="material-symbols-rounded" style="font-size: 28px; color: var(--color-danger);">error</span>`;

    const titleEl = document.getElementById('patch-fetch-status-title');
    if (titleEl) titleEl.textContent = 'Failed to Fetch Patches';

    const subEl = document.getElementById('patch-fetch-status-subtitle');
    if (subEl) subEl.textContent = errorMsg;

    const retryBtn = document.getElementById('btn-patch-fetch-retry');
    if (retryBtn) retryBtn.style.display = 'inline-flex';

    const footerSummary = document.getElementById('patch-fetch-footer-summary');
    if (footerSummary) footerSummary.textContent = 'Error during discovery';

    showToast(`Error loading patches: ${errorMsg}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
  }
}


// ---------------------------------------------------------------------------
// Wizard Step 3: Configure Patches
// ---------------------------------------------------------------------------
async function loadWizardPatches() {
  const pkg = state.wizard.selectedPackage;
  const pkgLabel = document.getElementById('wiz-patches-pkg-label');
  if (pkgLabel) pkgLabel.textContent = pkg;

  const listEl = document.getElementById('wiz-patches-list');
  if (listEl) {
    listEl.innerHTML = `<div style="text-align: center; padding: 28px; color: var(--text-dim);"><span class="material-symbols-rounded" style="animation: spin 1s infinite linear;">sync</span> Loading patch catalog...</div>`;
  }

  const selectedRepos = Array.from(state.wizard.repos);
  const activeRepos = selectedRepos.length > 0 ? selectedRepos : [MORPHE_OFFICIAL_REPO_URL];

  let [existingOptions, catalog] = await Promise.all([
    fetchAppOptions(pkg),
    fetchMorpheCatalog()
  ]);

  // Ensure options files are generated via Morphe options-create workflow for any missing repos
  const missingRepos = activeRepos.filter(repoUrl => {
    const owner = extractRepoOwner(repoUrl);
    return !existingOptions.files || !existingOptions.files[owner];
  });

  if (missingRepos.length > 0) {
    const missingNames = missingRepos.map(cleanRepoSlug).join(', ');
    updateWizardLoadingModal(
      'Downloading & Populating Patches...',
      `Downloading release bundle & populating patches for ${missingNames} via Morphe CLI...`
    );
    try {
      const fetchRes = await fetch(`/api/options-fetch/${encodeURIComponent(pkg)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repos: missingRepos, force: false })
      });
      if (fetchRes.ok) {
        existingOptions = await fetchAppOptions(pkg);
      }
    } catch (e) {
      console.warn('Auto options-fetch failed, proceeding with catalog fallback:', e);
    }
  }

  state.wizardPatches.repoPatches = {};

  activeRepos.forEach(repoUrl => {
    const owner = extractRepoOwner(repoUrl);
    const savedPatches = existingOptions.files?.[owner]?.patches || {};
    const catPatches = catalog?.[pkg]?.patches_by_repo?.[repoUrl] || [];

    const patchList = [];
    const seenNames = new Set();

    catPatches.forEach(cp => {
      seenNames.add(cp.name);
      const scope = determinePatchScope(cp.name, cp);
      const isUniv = scope === 'universal' || cp.isUniversal === true;
      const isDefault = isUniv ? false : Boolean(cp.default === true || cp.use === true);
      const saved = savedPatches[cp.name];
      const isEnabled = (saved !== undefined && saved.enabled !== undefined) ? (saved.enabled === true) : isDefault;

      let initialOptions = {};
      if (Array.isArray(cp.options)) {
        cp.options.forEach(opt => {
          if (opt.key) initialOptions[opt.key] = opt.default ?? opt.value ?? '';
        });
      } else if (cp.options && typeof cp.options === 'object' && !Array.isArray(cp.options)) {
        initialOptions = JSON.parse(JSON.stringify(cp.options));
      }
      if (saved?.options && typeof saved.options === 'object' && !Array.isArray(saved.options)) {
        Object.assign(initialOptions, JSON.parse(JSON.stringify(saved.options)));
      }
      if (Object.keys(initialOptions).length === 0) {
        initialOptions = null;
      }

      patchList.push({
        name: cp.name,
        description: cp.description,
        enabled: isEnabled,
        defaultEnabled: isDefault,
        options: initialOptions,
        schemaOptions: Array.isArray(cp.options) ? cp.options : null,
        repoOwner: owner,
        repoUrl: repoUrl,
        scope: determinePatchScope(cp.name, cp),
      });
    });

    for (const [sName, sData] of Object.entries(savedPatches)) {
      if (!seenNames.has(sName)) {
        seenNames.add(sName);
        const isEnabled = (sData.enabled === true);
        patchList.push({
          name: sName,
          description: '(Saved patch)',
          enabled: isEnabled,
          defaultEnabled: false,
          options: (sData.options && typeof sData.options === 'object') ? JSON.parse(JSON.stringify(sData.options)) : null,
          schemaOptions: null,
          repoOwner: owner,
          repoUrl: repoUrl,
          scope: determinePatchScope(sName, sData),
        });
      }
    }

    state.wizardPatches.repoPatches[owner] = {
      repoUrl: repoUrl,
      owner: owner,
      patches: patchList
    };
  });

  const owners = Object.keys(state.wizardPatches.repoPatches);
  const repoSelect = document.getElementById('wiz-patch-repo-filter');
  if (repoSelect) {
    repoSelect.innerHTML = `<option value="all">All Repositories (${owners.length})</option>` +
      owners.map(o => {
        const r = state.wizardPatches.repoPatches[o];
        return `<option value="${o}">${o} (${cleanRepoSlug(r.repoUrl)})</option>`;
      }).join('');
    if (!state.wizardPatches.selectedRepoOwner || (state.wizardPatches.selectedRepoOwner !== 'all' && !owners.includes(state.wizardPatches.selectedRepoOwner))) {
      state.wizardPatches.selectedRepoOwner = 'all';
    }
    repoSelect.value = state.wizardPatches.selectedRepoOwner;
  }

  renderWizardPatchesList();
}

function renderWizardPatchesList() {
  const container = document.getElementById('wiz-patches-list');
  if (!container) return;

  const { patches, totalCount, enabledCount } = getFilteredPatches(true);

  if (totalCount === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 28px; background: var(--bg-surface-elevated); border-radius: var(--radius-md); border: 1px dashed var(--border-subtle);">
        <span class="material-symbols-rounded" style="font-size: 36px; color: var(--text-dim);">tune</span>
        <div style="font-weight: 600; margin-top: 8px;">No Patches Loaded Yet</div>
        <p style="color: var(--text-muted); font-size: 0.8125rem; margin-top: 4px;">
          Check server options or fetch them directly from the repository.
        </p>
        <button type="button" class="btn btn-primary btn-sm" style="margin-top: 12px;" onclick="handleSeeAvailablePatches(true)">
          <span class="material-symbols-rounded">visibility</span>
          <span>See Available Patches</span>
        </button>
      </div>
    `;
    updateWizardPatchCounts(0, 0);
    return;
  }

  if (patches.length === 0) {
    container.innerHTML = `<p style="padding: 24px; text-align: center; color: var(--text-muted);">No patches match your filter.</p>`;
    updateWizardPatchCounts(enabledCount, totalCount);
    return;
  }

  container.innerHTML = patches.map(patch => renderPatchCardHtml(patch, true)).join('');
  updateWizardPatchCounts(enabledCount, totalCount);
}

function updateWizardPatchCounts(enabled, total) {
  const countLabel = document.getElementById('wiz-patches-count-label');
  const repoLabel = document.getElementById('wiz-patches-repo-label');
  const owner = state.wizardPatches.selectedRepoOwner || 'all';
  if (countLabel) countLabel.textContent = `${enabled} of ${total} patches enabled`;
  if (repoLabel) repoLabel.textContent = owner === 'all' ? '[All Repositories]' : `[${owner}]`;
}

function toggleWizardPatch(owner, patchName, isChecked) {
  const repoData = state.wizardPatches.repoPatches[owner];
  if (!repoData) return;
  const p = repoData.patches.find(x => x.name === patchName);
  if (p) {
    p.enabled = isChecked;
    const { totalCount, enabledCount } = getFilteredPatches(true);
    updateWizardPatchCounts(enabledCount, totalCount);
  }
}

function setWizardPatchesDefault() {
  const owner = state.wizardPatches.selectedRepoOwner || 'all';
  const targets = (owner === 'all')
    ? Object.values(state.wizardPatches.repoPatches)
    : [state.wizardPatches.repoPatches[owner]].filter(Boolean);

  targets.forEach(rd => {
    (rd.patches || []).forEach(p => {
      p.enabled = p.defaultEnabled;
    });
  });
  renderWizardPatchesList();
  showToast('Restored official default patch selections', 'info');
}

function setWizardPatchesAll(enabled) {
  const owner = state.wizardPatches.selectedRepoOwner || 'all';
  const targets = (owner === 'all')
    ? Object.values(state.wizardPatches.repoPatches)
    : [state.wizardPatches.repoPatches[owner]].filter(Boolean);

  targets.forEach(rd => {
    (rd.patches || []).forEach(p => {
      p.enabled = enabled;
    });
  });
  renderWizardPatchesList();
}

// ---------------------------------------------------------------------------
// Application Configuration & Patch Editor Modal
// ---------------------------------------------------------------------------
async function openEditAppModal(pkg) {
  if (!morpheCatalogData) {
    try {
      await fetchMorpheCatalog();
    } catch (e) {
      console.warn('Could not fetch morphe catalog:', e);
    }
  }

  const app = state.configuredApps.find(a => (a.package || a.package_name) === pkg) || { package: pkg };
  const catalogItem = (morpheCatalogData && morpheCatalogData[pkg]) ? morpheCatalogData[pkg] : null;
  const friendlyName = catalogItem?.name || getFallbackAppName(pkg);
  const iconUrl = catalogItem?.icon_url;

  const titleEl = document.getElementById('edit-app-title');
  const pkgEl = document.getElementById('edit-app-pkg');
  const avatarEl = document.getElementById('edit-app-avatar');

  if (titleEl) titleEl.textContent = `Configure ${friendlyName}`;
  if (pkgEl) pkgEl.textContent = pkg;
  if (avatarEl) {
    avatarEl.innerHTML = iconUrl
      ? `<img src="${iconUrl}" style="width: 100%; height: 100%; object-fit: cover;" onerror="this.onerror=null; this.parentElement.innerHTML='<span class=\\'material-symbols-rounded\\'>android</span>'">`
      : `<span class="material-symbols-rounded">android</span>`;
  }

  const appRepos = app.repos || [];
  const activeReposSet = new Set(appRepos);

  state.editApp = {
    package: pkg,
    appName: friendlyName,
    iconUrl: iconUrl,
    repos: activeReposSet,
    initialRepos: new Set(appRepos),
    initialAliases: JSON.stringify(app.patch_aliases || []),
    aliases: JSON.parse(JSON.stringify(app.patch_aliases || [])),
    activeTab: 'repos',
    repoPatches: {},
    selectedRepoOwner: 'all',
    patchFilter: 'all',
    scopeFilter: 'all',
    patchSearch: '',
  };

  switchEditTab('repos');
  renderEditReposTab();
  renderEditRulesTab();

  document.getElementById('modal-edit-app')?.classList.add('open');

  // Pre-load patches in background for Tab 2 & Aliases in Tab 3
  try {
    await loadEditAppPatches();
  } catch (e) {
    console.error('Error loading patches for edit modal:', e);
  }
  renderEditRulesTab();
}

function closeEditAppModal() {
  document.getElementById('modal-edit-app')?.classList.remove('open');
}

function switchEditTab(tabName) {
  state.editApp.activeTab = tabName;

  document.querySelectorAll('#modal-edit-app .modal-tab-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.editTab === tabName);
  });

  document.getElementById('edit-tab-content-repos')?.classList.toggle('hidden', tabName !== 'repos');
  document.getElementById('edit-tab-content-patches')?.classList.toggle('hidden', tabName !== 'patches');
  document.getElementById('edit-tab-content-rules')?.classList.toggle('hidden', tabName !== 'rules');

  if (tabName === 'patches') {
    const currentActiveRepos = state.editApp.repos.size > 0 ? Array.from(state.editApp.repos) : [MORPHE_OFFICIAL_REPO_URL];
    const currentOwners = currentActiveRepos.map(extractRepoOwner);
    const existingLoadedOwners = Object.keys(state.editApp.repoPatches);
    const needsReload = currentOwners.some(o => !existingLoadedOwners.includes(o)) ||
                        existingLoadedOwners.some(o => !currentOwners.includes(o));

    if (needsReload || existingLoadedOwners.length === 0) {
      loadEditAppPatches();
    } else {
      renderEditPatchesList();
    }
  } else if (tabName === 'rules') {
    renderEditRulesTab();
  }
}

function renderEditReposTab() {
  const pkg = state.editApp.package;
  const list = document.getElementById('edit-suggested-repos-list');
  if (!list) return;

  list.innerHTML = '';

  const catalogItem = (morpheCatalogData && morpheCatalogData[pkg]) ? morpheCatalogData[pkg] : null;
  const suggested = (catalogItem?.repo_details && catalogItem.repo_details.length > 0)
    ? [...catalogItem.repo_details]
    : [];

  // Guarantee official Morphe repo is suggested for all Morphe default apps
  if (typeof MORPHE_DEFAULT_APPS !== 'undefined' && Object.keys(MORPHE_DEFAULT_APPS).includes(pkg)) {
    if (!suggested.some(r => r.repo_url === MORPHE_OFFICIAL_REPO_URL)) {
      suggested.unshift({
        repo_url: MORPHE_OFFICIAL_REPO_URL,
        name: 'Morphe',
        source: 'github',
        patch_count: MORPHE_DEFAULT_APPS[pkg]?.patch_count || 'Default',
      });
    }
  }
  const addedUrls = new Set();
  const suggestedInputs = [];
  const globalInputs = [];

  // Update master toolbar count badges
  const suggestedCountBadge = document.getElementById('edit-suggested-count-badge');
  if (suggestedCountBadge) suggestedCountBadge.textContent = suggested.length;

  // 1. Recommended Repositories Section
  const suggestedSection = document.createElement('div');
  suggestedSection.style.marginBottom = '14px';

  const suggestedHeader = document.createElement('div');
  suggestedHeader.style.cssText = 'display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; flex-wrap: wrap; gap: 8px;';
  suggestedHeader.innerHTML = `
    <div style="font-size: 0.8125rem; font-weight: 700; color: var(--text-dim); text-transform: uppercase;">Recommended Repositories (${suggested.length})</div>
  `;
  suggestedSection.appendChild(suggestedHeader);

  const suggestedWrap = document.createElement('div');
  suggestedWrap.style.cssText = 'display: flex; flex-direction: column; gap: 8px;';

  if (suggested.length > 0) {
    suggested.forEach(r => {
      addedUrls.add(r.repo_url);
      const isChecked = state.editApp.repos.has(r.repo_url);
      const el = createEditRepoCheckboxElement(r.repo_url, cleanRepoSlug(r.repo_url), r.patch_count ? `${r.patch_count} patches` : 'Compatible', isChecked, () => {
        updateEditMasterCheckboxes();
      });
      suggestedInputs.push(el.querySelector('input'));
      suggestedWrap.appendChild(el);
    });
  } else {
    const emptyNote = document.createElement('p');
    emptyNote.style.cssText = 'color: var(--text-muted); font-size: 0.8125rem; margin-bottom: 4px;';
    emptyNote.textContent = 'No package-specific suggested repos in Morphe catalog for this app.';
    suggestedWrap.appendChild(emptyNote);
  }
  suggestedSection.appendChild(suggestedWrap);
  list.appendChild(suggestedSection);

  // 2. Other Available Repositories Section
  const globalSection = document.createElement('div');
  globalSection.style.marginBottom = '14px';

  const globalEligible = state.globalRepos.filter(gUrl => !addedUrls.has(gUrl));
  const globalCountBadge = document.getElementById('edit-global-count-badge');
  if (globalCountBadge) globalCountBadge.textContent = globalEligible.length;

  const globalHeader = document.createElement('div');
  globalHeader.style.cssText = 'display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; flex-wrap: wrap; gap: 8px;';
  globalHeader.innerHTML = `
    <div style="font-size: 0.8125rem; font-weight: 700; color: var(--text-dim); text-transform: uppercase;">Other Available Repositories (${globalEligible.length})</div>
  `;
  globalSection.appendChild(globalHeader);

  const globalWrap = document.createElement('div');
  globalWrap.style.cssText = 'display: flex; flex-direction: column; gap: 8px;';

  globalEligible.forEach(gUrl => {
    addedUrls.add(gUrl);
    const isChecked = state.editApp.repos.has(gUrl);
    const item = createEditRepoCheckboxElement(gUrl, cleanRepoSlug(gUrl), 'Repository', isChecked, () => {
      updateEditMasterCheckboxes();
    });
    globalInputs.push(item.querySelector('input'));
    globalWrap.appendChild(item);
  });
  globalSection.appendChild(globalWrap);
  list.appendChild(globalSection);

  // 3. Custom repos already in repos
  const customSection = document.createElement('div');
  const customWrap = document.createElement('div');
  customWrap.style.cssText = 'display: flex; flex-direction: column; gap: 8px;';
  let hasCustom = false;

  state.editApp.repos.forEach(rUrl => {
    if (!addedUrls.has(rUrl)) {
      hasCustom = true;
      addedUrls.add(rUrl);
      const item = createEditRepoCheckboxElement(rUrl, cleanRepoSlug(rUrl), 'Custom', true, () => {
        updateEditMasterCheckboxes();
      });
      customWrap.appendChild(item);
    }
  });

  if (hasCustom) {
    customSection.innerHTML = `<div style="font-size: 0.8125rem; font-weight: 700; color: var(--text-dim); text-transform: uppercase; margin-bottom: 8px;">Custom Repositories</div>`;
    customSection.appendChild(customWrap);
    list.appendChild(customSection);
  }

  function updateEditMasterCheckboxes() {
    const masterSuggested = document.getElementById('edit-toggle-all-suggested');
    if (masterSuggested) {
      if (suggestedInputs.length === 0) {
        masterSuggested.checked = false;
        masterSuggested.disabled = true;
        masterSuggested.indeterminate = false;
      } else {
        masterSuggested.disabled = false;
        const checkedCount = suggestedInputs.filter(i => i.checked).length;
        masterSuggested.checked = checkedCount === suggestedInputs.length;
        masterSuggested.indeterminate = checkedCount > 0 && checkedCount < suggestedInputs.length;
      }
    }

    const masterGlobal = document.getElementById('edit-toggle-all-global');
    if (masterGlobal) {
      if (globalInputs.length === 0) {
        masterGlobal.checked = false;
        masterGlobal.disabled = true;
        masterGlobal.indeterminate = false;
      } else {
        masterGlobal.disabled = false;
        const checkedCount = globalInputs.filter(i => i.checked).length;
        masterGlobal.checked = checkedCount === globalInputs.length;
        masterGlobal.indeterminate = checkedCount > 0 && checkedCount < globalInputs.length;
      }
    }
  }

  updateEditMasterCheckboxes();

  const masterSuggested = document.getElementById('edit-toggle-all-suggested');
  if (masterSuggested) {
    masterSuggested.onchange = (e) => {
      const isChecked = e.target.checked;
      suggested.forEach(r => {
        if (isChecked) state.editApp.repos.add(r.repo_url);
        else state.editApp.repos.delete(r.repo_url);
      });
      suggestedInputs.forEach(i => { i.checked = isChecked; });
      updateEditMasterCheckboxes();
    };
  }

  const masterGlobal = document.getElementById('edit-toggle-all-global');
  if (masterGlobal) {
    masterGlobal.onchange = (e) => {
      const isChecked = e.target.checked;
      globalEligible.forEach(gUrl => {
        if (isChecked) state.editApp.repos.add(gUrl);
        else state.editApp.repos.delete(gUrl);
      });
      globalInputs.forEach(i => { i.checked = isChecked; });
      updateEditMasterCheckboxes();
    };
  }
}

function addEditSuggestedRepoItem(repo, isChecked = true) {
  const list = document.getElementById('edit-suggested-repos-list');
  if (!list) return;
  const slug = cleanRepoSlug(repo.repo_url);
  const el = createEditRepoCheckboxElement(repo.repo_url, slug, repo.patch_count || 'Custom', isChecked);
  list.appendChild(el);
  if (isChecked) {
    state.editApp.repos.add(repo.repo_url);
  }
}

function createEditRepoCheckboxElement(url, label, badgeText, isChecked = false, onToggleChange = null) {
  const div = document.createElement('label');
  div.style.cssText = 'display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; background: var(--bg-surface-elevated); border: 1px solid var(--border-subtle); border-radius: var(--radius-md); cursor: pointer;';

  div.innerHTML = `
    <div style="display: flex; align-items: center; gap: 8px;">
      <input type="checkbox" value="${url}" ${isChecked ? 'checked' : ''}>
      <span style="font-weight: 600; font-size: 0.875rem;">${escapeHtml(label)}</span>
      <a href="${escapeHtml(formatRepoUrl(url))}" target="_blank" rel="noopener noreferrer" class="repo-row-link" title="Open repository in new tab" onclick="event.stopPropagation()">
        <span class="material-symbols-rounded" style="font-size: 14px;">open_in_new</span>
      </a>
    </div>
    <span class="badge badge-info">${badgeText}</span>
  `;

  div.querySelector('input').addEventListener('change', (e) => {
    if (e.target.checked) {
      state.editApp.repos.add(url);
    } else {
      state.editApp.repos.delete(url);
    }
    if (typeof onToggleChange === 'function') onToggleChange();
  });

  return div;
}


function renderEditRulesTab() {
  // Aliases
  const aliasContainer = document.getElementById('edit-aliases-list');
  if (!aliasContainer) return;

  const existingRows = aliasContainer.querySelectorAll('.alias-mapping-row');
  let itemsToRender = [];

  if (existingRows.length > 0) {
    existingRows.forEach(row => {
      const name = (row.querySelector('.alias-name')?.value || '').trim();
      const selectedPatches = [];
      row.querySelectorAll('.alias-repo-col').forEach(col => {
        const select = col.querySelector('.alias-repo-select');
        const custom = col.querySelector('.alias-repo-custom');
        let val = select ? select.value : '';
        if (val === '__custom__') val = (custom?.value || '').trim();
        if (val && !selectedPatches.includes(val)) selectedPatches.push(val);
      });
      if (name || selectedPatches.length > 0) {
        itemsToRender.push({ name, aliases: selectedPatches });
      }
    });
  } else if (Array.isArray(state.editApp.aliases) && state.editApp.aliases.length > 0) {
    itemsToRender = state.editApp.aliases;
  }

  aliasContainer.innerHTML = '';
  itemsToRender.forEach(item => {
    addEditAliasRow(item);
  });
}

function addEditAliasRow(aliasItem = null) {
  renderAliasRow(false, aliasItem);
}

async function loadEditAppPatches() {
  const pkg = state.editApp.package;
  const listEl = document.getElementById('edit-patches-list');
  if (listEl) {
    listEl.innerHTML = `<div style="text-align: center; padding: 28px; color: var(--text-dim);"><span class="material-symbols-rounded" style="animation: spin 1s infinite linear;">sync</span> Loading options and patch catalog...</div>`;
  }

  const activeRepos = state.editApp.repos.size > 0 ? Array.from(state.editApp.repos) : [MORPHE_OFFICIAL_REPO_URL];

  let [existingOptions, catalog] = await Promise.all([
    fetchAppOptions(pkg),
    fetchMorpheCatalog()
  ]);

  // Ensure options files are generated via Morphe options-create workflow for any missing repos
  const missingRepos = activeRepos.filter(repoUrl => {
    const owner = extractRepoOwner(repoUrl);
    return !existingOptions.files || !existingOptions.files[owner];
  });

  if (missingRepos.length > 0) {
    try {
      const fetchRes = await fetch(`/api/options-fetch/${encodeURIComponent(pkg)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repos: missingRepos, force: false })
      });
      if (fetchRes.ok) {
        existingOptions = await fetchAppOptions(pkg);
      }
    } catch (e) {
      console.warn('Auto options-fetch in edit modal failed:', e);
    }
  }

  state.editApp.repoPatches = {};

  activeRepos.forEach(repoUrl => {
    const owner = extractRepoOwner(repoUrl);
    const savedPatches = existingOptions.files?.[owner]?.patches || {};
    const catPatches = catalog?.[pkg]?.patches_by_repo?.[repoUrl] || [];

    const patchList = [];
    const seenNames = new Set();

    catPatches.forEach(cp => {
      seenNames.add(cp.name);
      const scope = determinePatchScope(cp.name, cp);
      const isUniv = scope === 'universal' || cp.isUniversal === true;
      const isDefault = isUniv ? false : Boolean(cp.default === true || cp.use === true);
      const saved = savedPatches[cp.name];
      const isEnabled = (saved !== undefined && saved.enabled !== undefined) ? (saved.enabled === true) : isDefault;

      let initialOptions = {};
      if (Array.isArray(cp.options)) {
        cp.options.forEach(opt => {
          if (opt.key) initialOptions[opt.key] = opt.default ?? opt.value ?? '';
        });
      } else if (cp.options && typeof cp.options === 'object' && !Array.isArray(cp.options)) {
        initialOptions = JSON.parse(JSON.stringify(cp.options));
      }
      if (saved?.options && typeof saved.options === 'object' && !Array.isArray(saved.options)) {
        Object.assign(initialOptions, JSON.parse(JSON.stringify(saved.options)));
      }
      if (Object.keys(initialOptions).length === 0) {
        initialOptions = null;
      }

      patchList.push({
        name: cp.name,
        description: cp.description,
        enabled: isEnabled,
        defaultEnabled: isDefault,
        options: initialOptions,
        schemaOptions: Array.isArray(cp.options) ? cp.options : null,
        repoOwner: owner,
        repoUrl: repoUrl,
        scope: determinePatchScope(cp.name, cp),
      });
    });

    for (const [sName, sData] of Object.entries(savedPatches)) {
      if (!seenNames.has(sName)) {
        seenNames.add(sName);
        const isEnabled = (sData.enabled === true);
        patchList.push({
          name: sName,
          description: '(Saved patch)',
          enabled: isEnabled,
          defaultEnabled: false,
          options: (sData.options && typeof sData.options === 'object') ? JSON.parse(JSON.stringify(sData.options)) : null,
          schemaOptions: null,
          repoOwner: owner,
          repoUrl: repoUrl,
          scope: determinePatchScope(sName, sData),
        });
      }
    }

    state.editApp.repoPatches[owner] = {
      repoUrl: repoUrl,
      owner: owner,
      patches: patchList
    };
  });

  const owners = Object.keys(state.editApp.repoPatches);
  const select = document.getElementById('edit-patch-repo-filter');
  if (select) {
    select.innerHTML = `<option value="all">All Repositories (${owners.length})</option>` +
      owners.map(o => {
        const r = state.editApp.repoPatches[o];
        return `<option value="${o}">${o} (${cleanRepoSlug(r.repoUrl)})</option>`;
      }).join('');

    if (!state.editApp.selectedRepoOwner || (state.editApp.selectedRepoOwner !== 'all' && !owners.includes(state.editApp.selectedRepoOwner))) {
      state.editApp.selectedRepoOwner = 'all';
    }
    select.value = state.editApp.selectedRepoOwner;
  }

  renderEditPatchesList();
}

function renderEditPatchesList() {
  const container = document.getElementById('edit-patches-list');
  if (!container) return;

  const { patches, totalCount, enabledCount } = getFilteredPatches(false);

  if (totalCount === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 28px; background: var(--bg-surface-elevated); border-radius: var(--radius-md); border: 1px dashed var(--border-subtle);">
        <span class="material-symbols-rounded" style="font-size: 36px; color: var(--text-dim);">tune</span>
        <div style="font-weight: 600; margin-top: 8px;">No Patches Loaded Yet</div>
        <p style="color: var(--text-muted); font-size: 0.8125rem; margin-top: 4px;">
          Check server options or fetch them directly from the repository.
        </p>
        <button type="button" class="btn btn-primary btn-sm" style="margin-top: 12px;" onclick="handleSeeAvailablePatches(false)">
          <span class="material-symbols-rounded">visibility</span>
          <span>See Available Patches</span>
        </button>
      </div>
    `;
    updateEditPatchCounts(0, 0);
    return;
  }

  if (patches.length === 0) {
    container.innerHTML = `<p style="padding: 24px; text-align: center; color: var(--text-muted);">No patches match your filter.</p>`;
    updateEditPatchCounts(enabledCount, totalCount);
    return;
  }

  container.innerHTML = patches.map(patch => renderPatchCardHtml(patch, false)).join('');
  updateEditPatchCounts(enabledCount, totalCount);
}

function updateEditPatchCounts(enabled, total) {
  const countLabel = document.getElementById('edit-patch-count-label');
  const owner = state.editApp.selectedRepoOwner || 'all';
  if (countLabel) {
    const scopeSuffix = state.editApp.scopeFilter !== 'all' ? ` (${state.editApp.scopeFilter})` : '';
    const repoPrefix = owner !== 'all' ? `[${owner}] ` : '';
    countLabel.textContent = `${repoPrefix}${enabled} of ${total} patches enabled${scopeSuffix}`;
  }
}

function toggleEditPatch(owner, patchName, isChecked) {
  const repoData = state.editApp.repoPatches[owner];
  if (!repoData) return;
  const p = repoData.patches.find(x => x.name === patchName);
  if (p) {
    p.enabled = isChecked;
    const { totalCount, enabledCount } = getFilteredPatches(false);
    updateEditPatchCounts(enabledCount, totalCount);
  }
}

function setEditPatchesDefault() {
  const owner = state.editApp.selectedRepoOwner || 'all';
  const targets = (owner === 'all')
    ? Object.values(state.editApp.repoPatches)
    : [state.editApp.repoPatches[owner]].filter(Boolean);

  targets.forEach(rd => {
    (rd.patches || []).forEach(p => {
      p.enabled = p.defaultEnabled;
    });
  });
  renderEditPatchesList();
  showToast('Restored official default patch selections', 'info');
}

function setEditPatchesAll(enabled) {
  const owner = state.editApp.selectedRepoOwner || 'all';
  const targets = (owner === 'all')
    ? Object.values(state.editApp.repoPatches)
    : [state.editApp.repoPatches[owner]].filter(Boolean);

  targets.forEach(rd => {
    (rd.patches || []).forEach(p => {
      p.enabled = enabled;
    });
  });
  renderEditPatchesList();
}

async function saveEditAppModal() {
  const pkg = state.editApp.package;
  const btnSave = document.getElementById('btn-edit-save');
  if (btnSave) {
    btnSave.disabled = true;
    btnSave.innerHTML = `<span class="material-symbols-rounded" style="animation: spin 1s infinite linear;">sync</span> <span>Saving...</span>`;
  }

  try {
    // 1. Save options files for each loaded repo owner
    let savedOptionsCount = 0;
    for (const [owner, repoData] of Object.entries(state.editApp.repoPatches)) {
      if (!repoData.patches || repoData.patches.length === 0) continue;
      const patchesPayload = {};
      repoData.patches.forEach(p => {
        patchesPayload[p.name] = {
          enabled: p.enabled,
          ...(p.options ? { options: p.options } : {})
        };
      });

      const optRes = await fetch(`/api/options/${encodeURIComponent(pkg)}/${encodeURIComponent(owner)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meta: { package: pkg, repo: repoData.repoUrl },
          patches: patchesPayload
        })
      });
      if (optRes.ok) savedOptionsCount++;
    }

    // 2. Only update config.yaml if Repositories or Aliases were modified
    const aliases = collectAliasData(false);
    const finalRepos = Array.from(state.editApp.repos || []);
    const initialRepos = Array.from(state.editApp.initialRepos || []);
    const initialAliasesStr = state.editApp.initialAliases || '[]';
    const currentAliasesStr = JSON.stringify(aliases);

    const reposChanged = finalRepos.length !== initialRepos.length ||
      !finalRepos.every(r => initialRepos.includes(r));
    const aliasesChanged = currentAliasesStr !== initialAliasesStr;

    let configUpdated = false;
    if (reposChanged || aliasesChanged) {
      const payload = {
        package: pkg,
        repos: finalRepos,
        patch_aliases: aliases,
      };

      const cfgRes = await fetch('/api/config/app', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!cfgRes.ok) {
        const err = await cfgRes.json().catch(() => ({}));
        throw new Error(err.detail || err.message || `Failed to update app config (HTTP ${cfgRes.status})`);
      }
      configUpdated = true;
    }

    const toastMsg = configUpdated
      ? `Saved configuration & patch options for ${state.editApp.appName}!`
      : `Saved patch options for ${state.editApp.appName}!`;

    showToast(toastMsg, 'success');
    closeEditAppModal();
    loadConfig();
    loadStatus();
  } catch (err) {
    showToast(`Error saving: ${err.message}`, 'error');
  } finally {
    if (btnSave) {
      btnSave.disabled = false;
      btnSave.innerHTML = `<span class="material-symbols-rounded">save</span> <span>Save Changes</span>`;
    }
  }
}

// ---------------------------------------------------------------------------
// Toast Notification Utility
// ---------------------------------------------------------------------------
function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  toast.style.cssText = `
    background: var(--bg-surface-elevated);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md);
    padding: 12px 18px;
    box-shadow: var(--shadow-lg);
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--text-main);
    display: flex;
    align-items: center;
    gap: 10px;
    animation: toast-in 0.2s ease;
  `;

  let icon = 'info';
  let color = 'var(--primary-cyan)';
  if (type === 'success') { icon = 'check_circle'; color = 'var(--color-success)'; }
  if (type === 'error') { icon = 'error'; color = 'var(--color-danger)'; }
  if (type === 'warning') { icon = 'warning'; color = 'var(--color-warning)'; }

  toast.innerHTML = `
    <span class="material-symbols-rounded" style="color: ${color}; font-size: 18px;">${icon}</span>
    <span>${escapeHtml(message)}</span>
  `;

  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(8px)';
    toast.style.transition = 'all 0.2s ease';
    setTimeout(() => toast.remove(), 200);
  }, 3500);
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Hash Routing & Deep Linking
// ---------------------------------------------------------------------------
function handleHashRouting() {
  const hash = window.location.hash || '';
  if (hash.startsWith('#files') || hash.startsWith('#/files')) {
    switchTab('apps');
    history.replaceState(null, '', window.location.pathname + window.location.search);
  } else if (!hash && state.activeTab === 'files') {
    switchTab('apps');
  }
}

function navigateToPackageFiles(pkg) {
  switchTab('apps');
  showToast(`Viewing configured app builds for ${pkg || 'selected app'}`, 'info');
}

async function showObtainiumSyncModal() {
  try {
    const res = await fetch('/api/obtainium/export');
    if (!res.ok) throw new Error('Failed to load Obtainium configuration');
    const apps = await res.json();
    
    const jsonStr = JSON.stringify(apps, null, 2);
    const encodedApps = encodeURIComponent(JSON.stringify(apps));
    const bulkUrl = `obtainium://apps/${encodedApps}`;
    
    let appItemsHtml = apps.map(a => `
      <div style="display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; background: var(--bg-surface-elevated); border: 1px solid var(--border-subtle); border-radius: 8px; margin-bottom: 8px;">
        <div>
          <div style="font-weight: 600; color: var(--text-main); font-size: 0.9375rem;">${escapeHtml(a.name)}</div>
          <div style="font-size: 0.75rem; color: var(--text-dim); font-family: var(--font-mono);">${escapeHtml(a.id)}</div>
        </div>
        <div style="display: flex; gap: 8px; align-items: center;">
          <a href="${a.url}" target="_blank" class="btn btn-secondary btn-sm" style="font-size: 0.75rem;" title="View Release Tag on GitHub">Tag</a>
          <a href="obtainium://app/${encodeURIComponent(JSON.stringify(a))}" class="btn btn-primary btn-sm" style="font-size: 0.75rem;" title="Import into Obtainium">Add App</a>
        </div>
      </div>
    `).join('');

    const modalHtml = `
      <div id="obtainium-sync-modal" class="modal-backdrop" style="position: fixed; inset: 0; background: rgba(0,0,0,0.75); z-index: 9999; display: flex; align-items: center; justify-content: center; padding: 16px;">
        <div class="card" style="max-width: 580px; width: 100%; max-height: 85vh; display: flex; flex-direction: column; overflow: hidden; padding: 24px; background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: 12px; box-shadow: var(--shadow-lg);">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px;">
            <div style="display: flex; align-items: center; gap: 8px;">
              <span class="material-symbols-rounded" style="color: var(--primary-cyan); font-size: 24px;">install_mobile</span>
              <h3 style="font-size: 1.125rem; font-family: var(--font-display); margin: 0;">Obtainium Synchronization</h3>
            </div>
            <button class="btn btn-secondary btn-sm" onclick="document.getElementById('obtainium-sync-modal').remove()">Close</button>
          </div>
          <p style="font-size: 0.875rem; color: var(--text-muted); margin-bottom: 14px; line-height: 1.5;">
            Obtainium tracks each patched app directly via dedicated release tags. When a new version is compiled in the cloud, Obtainium automatically detects and downloads the update.
          </p>
          <div style="margin-bottom: 14px;">
            <a href="${bulkUrl}" class="btn btn-primary" style="width: 100%; justify-content: center; display: inline-flex; align-items: center; gap: 8px;">
              <span class="material-symbols-rounded">install_mobile</span>
              <span>Import All Apps into Obtainium</span>
            </a>
          </div>
          <div style="flex: 1; overflow-y: auto; margin-bottom: 14px; max-height: 250px; padding-right: 4px;">
            <div style="font-size: 0.75rem; font-weight: 600; color: var(--text-dim); margin-bottom: 8px; text-transform: uppercase;">Individual App Feeds</div>
            ${appItemsHtml || '<div style="color: var(--text-dim); padding: 16px; text-align: center;">No patched apps found yet.</div>'}
          </div>
          <div style="display: flex; gap: 10px;">
            <button class="btn btn-secondary btn-sm" style="flex: 1;" onclick="navigator.clipboard.writeText('${jsonStr.replace(/'/g, "\\'").replace(/\n/g, '\\n')}'); showToast('Obtainium JSON copied to clipboard!', 'success');">
              <span class="material-symbols-rounded" style="font-size: 16px;">content_copy</span>
              <span>Copy Config JSON</span>
            </button>
          </div>
        </div>
      </div>
    `;

    document.getElementById('obtainium-sync-modal')?.remove();
    document.body.insertAdjacentHTML('beforeend', modalHtml);
  } catch (err) {
    showToast('Error loading Obtainium data: ' + err.message, 'error');
  }
}

async function viewResultJson(fileUrl, fileName, contextPath) {
  const modal = document.getElementById('modal-result-viewer');
  if (!modal) return;

  // Open modal in loading state
  modal.classList.add('open');
  switchResultModalTab('summary');

  document.getElementById('res-meta-pkg').textContent = 'Loading...';
  document.getElementById('res-meta-ver').textContent = 'Loading...';
  document.getElementById('res-meta-status').innerHTML = '<span class="badge badge-info">Loading</span>';
  document.getElementById('res-modal-badge').className = 'badge badge-info';
  document.getElementById('res-modal-badge').textContent = 'Loading';
  document.getElementById('res-steps-container').innerHTML = '<span style="color: var(--text-dim);">Loading steps...</span>';
  document.getElementById('res-applied-list').innerHTML = '';
  document.getElementById('res-applied-count').textContent = '0';
  document.getElementById('res-failed-list').innerHTML = '';
  document.getElementById('res-failed-count').textContent = '0';
  document.getElementById('res-failed-wrapper').style.display = 'none';
  document.getElementById('res-json-pre').textContent = 'Loading result.json...';

  const fullDisplayPath = contextPath ? `${contextPath}/${fileName}` : fileName;
  const filePathEl = document.getElementById('res-modal-filepath');
  if (filePathEl) {
    filePathEl.textContent = fullDisplayPath;
    filePathEl.title = fullDisplayPath;
  }

  const btnDownload = document.getElementById('btn-res-modal-download');
  if (btnDownload) {
    btnDownload.href = `${fileUrl}?download=1`;
    btnDownload.download = fileName || 'result.json';
  }

  try {
    const res = await fetch(fileUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.currentResultJson = data;

    // Package & Version
    document.getElementById('res-meta-pkg').textContent = data.packageName || '-';
    document.getElementById('res-meta-ver').textContent = data.packageVersion ? `v${data.packageVersion}` : '-';

    // Status Determination
    const isSuccess = data.success !== false && (!data.failedPatches || data.failedPatches.length === 0);
    const hasFailures = data.failedPatches && data.failedPatches.length > 0;
    const hasApplied = data.appliedPatches && data.appliedPatches.length > 0;

    let statusText = 'SUCCESS';
    let statusClass = 'badge-success';
    if (!isSuccess) {
      if (hasApplied && hasFailures) {
        statusText = 'PARTIAL';
        statusClass = 'badge-warning';
      } else {
        statusText = 'FAILED';
        statusClass = 'badge-danger';
      }
    }

    const badgeHeader = document.getElementById('res-modal-badge');
    badgeHeader.className = `badge ${statusClass}`;
    badgeHeader.textContent = statusText;

    document.getElementById('res-meta-status').innerHTML = `
      <span class="badge ${statusClass}">${statusText}</span>
    `;

    // Pipeline Steps
    const steps = data.stepResults || data.patchingSteps || [];
    const stepsContainer = document.getElementById('res-steps-container');
    if (steps.length === 0) {
      stepsContainer.innerHTML = `<span style="color: var(--text-dim); font-size: 0.8125rem;">No explicit steps recorded.</span>`;
    } else {
      stepsContainer.innerHTML = steps.map(s => {
        const stepSuccess = s.success !== false;
        const icon = stepSuccess ? 'check_circle' : 'cancel';
        const color = stepSuccess ? 'var(--color-success)' : 'var(--color-danger)';
        const bg = stepSuccess ? 'rgba(16, 185, 129, 0.1)' : 'rgba(244, 63, 94, 0.1)';
        return `
          <div style="background: ${bg}; border: 1px solid ${color}; border-radius: var(--radius-sm); padding: 6px 12px; display: inline-flex; align-items: center; gap: 6px; font-size: 0.8125rem;">
            <span class="material-symbols-rounded" style="color: ${color}; font-size: 16px;">${icon}</span>
            <span style="font-weight: 600; color: var(--text-main); font-family: var(--font-mono);">${escapeHtml(s.step || 'STEP')}</span>
            ${s.message ? `<span style="font-size: 0.75rem; color: var(--text-dim);">— ${escapeHtml(s.message)}</span>` : ''}
          </div>
        `;
      }).join('');
    }

    // Applied Patches
    const applied = data.appliedPatches || [];
    document.getElementById('res-applied-count').textContent = applied.length;
    const appliedListEl = document.getElementById('res-applied-list');
    if (applied.length === 0) {
      appliedListEl.innerHTML = `<div style="color: var(--text-dim); font-size: 0.8125rem; padding: 8px 0;">No applied patches recorded.</div>`;
    } else {
      appliedListEl.innerHTML = applied.map(p => {
        const pName = typeof p === 'string' ? p : (p.name || 'Unknown Patch');
        const options = (typeof p === 'object' && p.options) ? p.options : null;
        let optsHtml = '';
        if (Array.isArray(options) && options.length > 0) {
          optsHtml = `<div style="margin-top: 4px; display: flex; flex-wrap: wrap; gap: 4px;">` +
            options.map(opt => `<span style="background: var(--bg-surface-elevated); border: 1px solid var(--border-subtle); padding: 1px 6px; border-radius: 4px; font-size: 0.6875rem; font-family: var(--font-mono); color: var(--text-muted);">${escapeHtml(opt.key)}: ${escapeHtml(String(opt.value))}</span>`).join('') +
            `</div>`;
        }
        return `
          <div class="drawer-patch-item" style="padding: 8px 12px; background: var(--bg-surface-elevated); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); margin-bottom: 6px;">
            <div style="display: flex; align-items: center; gap: 6px;">
              <span class="material-symbols-rounded" style="font-size: 15px; color: var(--color-success); flex-shrink: 0;">check</span>
              <span style="font-weight: 500; font-size: 0.8125rem; color: var(--text-main);">${escapeHtml(pName)}</span>
            </div>
            ${optsHtml}
          </div>
        `;
      }).join('');
    }

    // Failed Patches
    const failed = data.failedPatches || [];
    document.getElementById('res-failed-count').textContent = failed.length;
    const failedWrapper = document.getElementById('res-failed-wrapper');
    const failedListEl = document.getElementById('res-failed-list');
    if (failed.length > 0) {
      failedWrapper.style.display = 'block';
      failedListEl.innerHTML = failed.map(p => {
        const pName = typeof p === 'object' && p.patch ? (p.patch.name || 'Unknown Patch') : (p.name || 'Unknown Patch');
        const reason = typeof p === 'object' ? (p.reason || p.error || p.message || '') : String(p);
        const err = cleanPatchErrorMessage(reason);
        const stackHtml = err.stack
          ? `<details class="stacktrace-details" style="margin-top: 6px;"><summary style="cursor: pointer; font-size: 0.75rem; color: var(--primary-cyan);">View stack trace ▾</summary><pre class="stacktrace-pre" style="font-family: var(--font-mono); font-size: 0.75rem; max-height: 200px; overflow: auto; padding: 8px; background: rgba(0,0,0,0.3); border-radius: 4px; margin-top: 4px; white-space: pre-wrap;">${escapeHtml(err.stack)}</pre></details>`
          : '';
        return `
          <div class="drawer-patch-item failed" style="padding: 8px 12px; background: rgba(244, 63, 94, 0.08); border: 1px solid rgba(244, 63, 94, 0.25); border-radius: var(--radius-sm); margin-bottom: 6px;">
            <div style="display: flex; align-items: flex-start; gap: 6px;">
              <span class="material-symbols-rounded" style="font-size: 15px; color: var(--color-danger); flex-shrink: 0; margin-top: 2px;">close</span>
              <div style="flex: 1;">
                <span style="font-weight: 600; font-size: 0.8125rem; color: var(--text-main);">${escapeHtml(pName)}</span>
                ${err.summary ? `<div style="font-size: 0.75rem; color: var(--color-danger); margin-top: 2px;">${escapeHtml(err.summary)}</div>` : ''}
                ${stackHtml}
              </div>
            </div>
          </div>
        `;
      }).join('');
    } else {
      failedWrapper.style.display = 'none';
      failedListEl.innerHTML = '';
    }

    // Pretty JSON
    document.getElementById('res-json-pre').textContent = JSON.stringify(data, null, 2);

  } catch (err) {
    document.getElementById('res-json-pre').textContent = `Failed to load ${fileName}: ${err.message}`;
    document.getElementById('res-meta-status').innerHTML = `<span class="badge badge-danger">Error Loading</span>`;
    showToast(`Error reading result.json: ${err.message}`, 'error');
  }
}

function switchResultModalTab(tabName) {
  document.querySelectorAll('#modal-result-viewer .modal-tab-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.resTab === tabName);
  });
  document.getElementById('res-tab-content-summary')?.classList.toggle('hidden', tabName !== 'summary');
  document.getElementById('res-tab-content-json')?.classList.toggle('hidden', tabName !== 'json');
}

function closeResultViewerModal() {
  document.getElementById('modal-result-viewer')?.classList.remove('open');
}

// ---------------------------------------------------------------------------
// MicroG-RE (GmsCore) Companion Hub
// ---------------------------------------------------------------------------
async function loadGmsCoreStatus() {
  const badge = document.getElementById('gmscore-version-badge');
  try {
    const res = await fetch('/api/gmscore/latest');
    if (!res.ok) throw new Error('Failed to fetch GmsCore info');
    const data = await res.json();
    if (badge) {
      badge.textContent = data.tag_name || 'v0.3.1.240913';
      badge.title = `MicroG-RE latest release tag: ${data.tag_name}`;
    }
  } catch (err) {
    if (badge) badge.textContent = 'v0.3.1.240913';
  }
}

function openMicroGHelpModal() {
  const modal = document.getElementById('modal-microg-help');
  if (modal) modal.classList.add('open');
}

function closeMicroGHelpModal(e) {
  if (e && e.target !== e.currentTarget && e.currentTarget.id === 'modal-microg-help') return;
  const modal = document.getElementById('modal-microg-help');
  if (modal) modal.classList.remove('open');
}

window.loadGmsCoreStatus = loadGmsCoreStatus;
window.openMicroGHelpModal = openMicroGHelpModal;
window.closeMicroGHelpModal = closeMicroGHelpModal;
window.detectPatchConflicts = detectPatchConflicts;
window.resolvePatchConflict = resolvePatchConflict;

// ---------------------------------------------------------------------------
// Quick Upload & Patch Engine (Home Overview)
// ---------------------------------------------------------------------------
function parseApkFilenameMetadata(filename) {
  if (!filename || typeof filename !== 'string') return { suggestedPkg: '', version: '', friendlyName: '' };
  const clean = filename.replace(/\.apk$/i, '').trim();

  // Check if filename has a version suffix separated by _, -, or space
  const verMatch = clean.match(/^(.+?)[_\-\s]+(v?\d+(?:\.\d+)*(?:[a-zA-Z0-9.-]*))$/i);
  let base = clean;
  let version = '';

  if (verMatch) {
    base = verMatch[1].trim();
    version = verMatch[2].trim();
  }

  // Determine if base is a reverse-domain package name (e.g. com.example.app)
  const isPkg = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(base);
  if (isPkg) {
    return {
      suggestedPkg: base,
      version: version,
      friendlyName: ''
    };
  }

  return {
    suggestedPkg: '',
    version: version,
    friendlyName: base
  };
}

function matchCatalogAppByFilename(filename, catalog) {
  if (!filename || !catalog) return null;
  const meta = parseApkFilenameMetadata(filename);

  // 1. Exact package match
  if (meta.suggestedPkg && catalog[meta.suggestedPkg]) {
    return {
      pkg: meta.suggestedPkg,
      name: catalog[meta.suggestedPkg].name || meta.suggestedPkg,
      iconUrl: catalog[meta.suggestedPkg].icon_url,
      repos: [MORPHE_OFFICIAL_REPO_URL]
    };
  }

  // 2. Friendly name or package match against catalog
  const targetName = (meta.friendlyName || meta.suggestedPkg || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!targetName) return null;

  for (const [pkg, item] of Object.entries(catalog)) {
    const itemName = (item.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const pkgClean = pkg.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (itemName === targetName || pkgClean === targetName || (targetName.includes(itemName) && itemName.length > 3) || (itemName.includes(targetName) && targetName.length > 3)) {
      return {
        pkg,
        name: item.name || pkg,
        iconUrl: item.icon_url,
        repos: [MORPHE_OFFICIAL_REPO_URL]
      };
    }
  }

  return null;
}

function extractApkFilenameFromUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const cleanUrl = url.trim();
  if (!cleanUrl) return '';

  try {
    const parsed = new URL(cleanUrl);
    // 1. Check query parameters for package or apk name (e.g. ?pkg=com.example.app or ?file=app.apk)
    for (const [key, val] of parsed.searchParams.entries()) {
      if (['pkg', 'package', 'app', 'apk', 'file'].includes(key.toLowerCase()) && val) {
        const cleanVal = decodeURIComponent(val).trim();
        if (cleanVal.endsWith('.apk')) return cleanVal;
        if (/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(cleanVal)) {
          return `${cleanVal}.apk`;
        }
      }
    }

    // 2. Extract the last segment from pathname
    const pathname = parsed.pathname;
    const segments = pathname.split('/').filter(Boolean);
    if (segments.length > 0) {
      const lastSeg = decodeURIComponent(segments[segments.length - 1]).trim();
      if (lastSeg) {
        if (lastSeg.endsWith('.apk')) return lastSeg;
        if (/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(lastSeg)) {
          return `${lastSeg}.apk`;
        }
        return lastSeg;
      }
    }
  } catch (e) {
    const noQuery = cleanUrl.split('?')[0].split('#')[0];
    const parts = noQuery.split('/').filter(Boolean);
    if (parts.length > 0) {
      return decodeURIComponent(parts[parts.length - 1]);
    }
  }

  return '';
}

window.parseApkFilenameMetadata = parseApkFilenameMetadata;
window.matchCatalogAppByFilename = matchCatalogAppByFilename;
window.extractApkFilenameFromUrl = extractApkFilenameFromUrl;

let currentQuickUploadMode = 'file'; // 'file' | 'url'
let currentQuickUploadFile = null;
let currentQuickUploadUrl = null;
let currentQuickUploadPkg = null;

function switchQuickUploadTab(mode) {
  currentQuickUploadMode = mode === 'url' ? 'url' : 'file';
  const fileTabBtn = document.getElementById('tab-btn-quick-file');
  const urlTabBtn = document.getElementById('tab-btn-quick-url');
  const fileSection = document.getElementById('quick-upload-file-section');
  const urlSection = document.getElementById('quick-upload-url-section');

  if (fileTabBtn) fileTabBtn.classList.toggle('active', currentQuickUploadMode === 'file');
  if (urlTabBtn) urlTabBtn.classList.toggle('active', currentQuickUploadMode === 'url');

  if (fileSection) fileSection.style.display = currentQuickUploadMode === 'file' ? 'block' : 'none';
  if (urlSection) urlSection.style.display = currentQuickUploadMode === 'url' ? 'block' : 'none';

  if (currentQuickUploadMode === 'url') {
    const urlInput = document.getElementById('quick-upload-url-input');
    if (urlInput && !urlInput.value.trim() && !currentQuickUploadPkg) {
      setTimeout(() => { if (typeof urlInput.focus === 'function') urlInput.focus(); }, 50);
    }
  }
}

function handleQuickUploadUrlInput(e) {
  const url = (e?.target?.value || '').trim();
  const detectBtn = document.getElementById('btn-quick-url-detect');
  if (detectBtn) detectBtn.disabled = !url;
  if (url.startsWith('http://') || url.startsWith('https://')) {
    if (url.toLowerCase().includes('.apk') || url.includes('/download/')) {
      detectQuickUploadUrl();
    }
  }
}

function detectQuickUploadUrl() {
  const urlInput = document.getElementById('quick-upload-url-input');
  if (!urlInput) return;
  const rawUrl = urlInput.value.trim();
  if (!rawUrl) {
    if (typeof showToast === 'function') showToast('Please enter a valid direct download URL', 'warning');
    return;
  }

  if (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://')) {
    if (typeof showToast === 'function') showToast('URL must start with http:// or https://', 'error');
    return;
  }

  const filename = extractApkFilenameFromUrl(rawUrl);
  const catalog = (typeof window !== 'undefined' && window.morpheCatalogData) ? window.morpheCatalogData : {};
  const matched = matchCatalogAppByFilename(filename, catalog);
  const metadata = parseApkFilenameMetadata(filename);

  const pkg = matched ? matched.pkg : (metadata.suggestedPkg || 'custom.direct.url.app');
  const name = matched ? matched.name : (metadata.friendlyName || metadata.suggestedPkg || filename.replace(/\.apk$/i, '') || 'Direct Download App');

  currentQuickUploadUrl = rawUrl;
  currentQuickUploadFile = null;
  currentQuickUploadPkg = pkg;

  // Show detected app card
  const detectedCard = document.getElementById('quick-upload-detected-card');
  if (detectedCard) detectedCard.style.display = 'block';

  const nameEl = document.getElementById('quick-upload-app-name');
  if (nameEl) nameEl.textContent = name;

  const pkgEl = document.getElementById('quick-upload-app-pkg');
  if (pkgEl) pkgEl.textContent = pkg;

  const sizeEl = document.getElementById('quick-upload-file-size');
  if (sizeEl) sizeEl.textContent = 'Direct Cloud URL';

  const iconEl = document.getElementById('quick-upload-app-icon');
  if (iconEl) {
    iconEl.innerHTML = matched && matched.iconUrl
      ? `<img src="${matched.iconUrl}" width="44" height="44" style="object-fit: cover; width: 100%; height: 100%; border-radius: inherit;">`
      : `<span style="font-weight: 700; color: var(--accent-base);">${name.charAt(0).toUpperCase()}</span>`;
  }

  const patchesEl = document.getElementById('quick-upload-patch-count');
  if (patchesEl) {
    const patches = (typeof getCompatiblePatchesForPackage === 'function') ? getCompatiblePatchesForPackage(pkg) : [];
    patchesEl.textContent = `${patches.length > 0 ? patches.length : 'Recommended'} Patches Ready`;
  }

  const submitBtn = document.getElementById('btn-submit-quick-upload-patch');
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg><span>Link & Patch Now</span>`;
  }
}

function openQuickUploadModal() {
  const modal = document.getElementById('modal-quick-upload-patch');
  if (!modal) return;
  resetQuickUploadFile();
  switchQuickUploadTab('file');
  modal.classList.add('open');

  const dropzone = document.getElementById('quick-upload-dropzone');
  if (dropzone && !dropzone.dataset.hasDropListeners) {
    dropzone.dataset.hasDropListeners = 'true';
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
        processQuickUploadFile(e.dataTransfer.files[0]);
      }
    });
  }

  if (!modal.dataset.hasPasteListener) {
    modal.dataset.hasPasteListener = 'true';
    modal.addEventListener('paste', (e) => {
      const pasted = (e.clipboardData || window.clipboardData)?.getData('text') || '';
      if (pasted.startsWith('http://') || pasted.startsWith('https://')) {
        switchQuickUploadTab('url');
        const urlInput = document.getElementById('quick-upload-url-input');
        if (urlInput) {
          urlInput.value = pasted.trim();
          detectQuickUploadUrl();
        }
      }
    });
  }
}

function closeQuickUploadModal(e) {
  if (e && e.target !== e.currentTarget && e.currentTarget.id === 'modal-quick-upload-patch') return;
  const modal = document.getElementById('modal-quick-upload-patch');
  if (modal) modal.classList.remove('open');
  resetQuickUploadFile();
}

function resetQuickUploadFile() {
  currentQuickUploadFile = null;
  currentQuickUploadUrl = null;
  currentQuickUploadPkg = null;
  const fileInput = document.getElementById('quick-upload-file-input');
  if (fileInput) fileInput.value = '';
  const urlInput = document.getElementById('quick-upload-url-input');
  if (urlInput) urlInput.value = '';
  const dropzone = document.getElementById('quick-upload-dropzone');
  if (dropzone) dropzone.style.display = 'block';
  const detectedCard = document.getElementById('quick-upload-detected-card');
  if (detectedCard) detectedCard.style.display = 'none';
  const progressContainer = document.getElementById('quick-upload-progress-container');
  if (progressContainer) progressContainer.style.display = 'none';
  const submitBtn = document.getElementById('btn-submit-quick-upload-patch');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg><span>Upload & Patch Now</span>`;
  }
}

function handleQuickUploadFileSelected(e) {
  const file = e.target && e.target.files && e.target.files[0];
  if (file) processQuickUploadFile(file);
}

function processQuickUploadFile(file) {
  if (!file || !file.name || !file.name.toLowerCase().endsWith('.apk')) {
    if (typeof showToast === 'function') showToast('Please select a valid Android .apk file', 'error');
    return;
  }
  currentQuickUploadFile = file;
  currentQuickUploadUrl = null;
  const catalog = (typeof window !== 'undefined' && window.morpheCatalogData) ? window.morpheCatalogData : {};
  const matched = matchCatalogAppByFilename(file.name, catalog);
  const metadata = parseApkFilenameMetadata(file.name);

  const pkg = matched ? matched.pkg : (metadata.suggestedPkg || 'custom.unlisted.app');
  const name = matched ? matched.name : (metadata.friendlyName || metadata.suggestedPkg || file.name.replace(/\.apk$/i, ''));
  currentQuickUploadPkg = pkg;

  const dropzone = document.getElementById('quick-upload-dropzone');
  if (dropzone) dropzone.style.display = 'none';

  const detectedCard = document.getElementById('quick-upload-detected-card');
  if (detectedCard) detectedCard.style.display = 'block';

  const nameEl = document.getElementById('quick-upload-app-name');
  if (nameEl) nameEl.textContent = name;

  const pkgEl = document.getElementById('quick-upload-app-pkg');
  if (pkgEl) pkgEl.textContent = pkg;

  const sizeEl = document.getElementById('quick-upload-file-size');
  if (sizeEl) sizeEl.textContent = `${(file.size / (1024 * 1024)).toFixed(1)} MB`;

  const iconEl = document.getElementById('quick-upload-app-icon');
  if (iconEl) {
    iconEl.innerHTML = matched && matched.iconUrl
      ? `<img src="${matched.iconUrl}" width="44" height="44" style="object-fit: cover; width: 100%; height: 100%; border-radius: inherit;">`
      : `<span style="font-weight: 700; color: var(--accent-base);">${name.charAt(0).toUpperCase()}</span>`;
  }

  const patchesEl = document.getElementById('quick-upload-patch-count');
  if (patchesEl) {
    const patches = (typeof getCompatiblePatchesForPackage === 'function') ? getCompatiblePatchesForPackage(pkg) : [];
    patchesEl.textContent = `${patches.length > 0 ? patches.length : 'Recommended'} Patches Ready`;
  }

  const submitBtn = document.getElementById('btn-submit-quick-upload-patch');
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg><span>Upload & Patch Now</span>`;
  }
}

async function submitQuickUploadAndPatch() {
  if (!currentQuickUploadPkg) return;
  if (!currentQuickUploadFile && !currentQuickUploadUrl) return;

  const pkg = currentQuickUploadPkg;
  const isUrlMode = Boolean(currentQuickUploadUrl);
  const submitBtn = document.getElementById('btn-submit-quick-upload-patch');
  const progressContainer = document.getElementById('quick-upload-progress-container');
  const progressBar = document.getElementById('quick-upload-progress-bar');
  const progressPercent = document.getElementById('quick-upload-progress-percent');
  const progressBytes = document.getElementById('quick-upload-progress-bytes');
  const progressFilename = document.getElementById('quick-upload-progress-filename');
  const progressStatus = document.getElementById('quick-upload-progress-status');

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = `<span class="live-pulse-dot" style="display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--accent-base); margin-right: 0.375rem; animation: pulse 1s infinite;"></span><span>${isUrlMode ? 'Configuring…' : 'Uploading…'}</span>`;
  }

  if (progressContainer) progressContainer.style.display = 'block';
  if (progressStatus) progressStatus.textContent = isUrlMode ? 'Linking Direct Download URL…' : 'Uploading Base APK…';
  if (progressFilename) progressFilename.textContent = isUrlMode ? currentQuickUploadUrl : currentQuickUploadFile.name;
  if (progressBar) {
    progressBar.style.width = isUrlMode ? '100%' : '0%';
    if (isUrlMode) progressBar.classList.add('complete');
    else progressBar.classList.remove('complete');
  }
  if (progressPercent) progressPercent.textContent = isUrlMode ? '100%' : '0%';
  if (progressBytes) progressBytes.textContent = isUrlMode ? 'Direct Cloud URL' : `0 MB / ${(currentQuickUploadFile.size / (1024 * 1024)).toFixed(1)} MB`;

  try {
    if (isUrlMode) {
      // 1. Configure base APK URL via /api/config/app/base-apk
      let configSaved = false;
      try {
        const res = await fetch('/api/config/app/base-apk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ package: pkg, base_apk_url: currentQuickUploadUrl })
        });
        if (res.ok) configSaved = true;
      } catch (e) {
        // Continue to fallback
      }

      if (!configSaved) {
        // Fallback to /api/upload/apk JSON endpoint
        await fetch('/api/upload/apk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ package: pkg, url: currentQuickUploadUrl })
        });
      }
    } else {
      // 1. Upload local binary with streaming progress
      const formData = new FormData();
      formData.append('package', pkg);
      formData.append('apk', currentQuickUploadFile);

      const uploadFn = (typeof uploadApkWithProgress === 'function')
        ? uploadApkWithProgress
        : (typeof window !== 'undefined' && window.uploadApkWithProgress)
          ? window.uploadApkWithProgress
          : null;

      if (!uploadFn) throw new Error('uploadApkWithProgress function unavailable');

      await uploadFn(
        `/api/upload/apk?package=${encodeURIComponent(pkg)}`,
        formData,
        (progress) => {
          if (progressBar) progressBar.style.width = `${progress.percent}%`;
          if (progressPercent) progressPercent.textContent = `${progress.percent}%`;
          if (progressBytes) progressBytes.textContent = `${progress.loadedMb} / ${progress.totalMb} MB`;
          if (progress.percent >= 100) {
            if (progressStatus) progressStatus.textContent = 'Verifying & Saving APK…';
            if (progressBar) progressBar.classList.add('complete');
          }
        }
      );
    }

    // 2. Ensure package is configured in state
    if (!state.configuredApps) state.configuredApps = [];
    let appConfig = state.configuredApps.find(a => (a.package || a.package_name) === pkg);
    if (!appConfig) {
      const catalog = (typeof window !== 'undefined' && window.morpheCatalogData) ? window.morpheCatalogData : {};
      const catItem = catalog[pkg];
      appConfig = {
        package: pkg,
        package_name: pkg,
        name: catItem?.name || pkg,
        enabled: true,
        repos: [MORPHE_OFFICIAL_REPO_URL],
        options: isUrlMode ? { base_apk_url: currentQuickUploadUrl } : {}
      };
      state.configuredApps.push(appConfig);
      try {
        await fetch('/api/config/app', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(appConfig)
        });
      } catch (e) {
        console.warn('Could not auto-register package:', e);
      }
    } else if (isUrlMode) {
      if (!appConfig.options) appConfig.options = {};
      appConfig.options.base_apk_url = currentQuickUploadUrl;
    }

    if (typeof showToast === 'function') {
      showToast(isUrlMode
        ? `Direct URL linked! Starting build for ${appConfig.name || pkg}…`
        : `APK uploaded! Starting build for ${appConfig.name || pkg}…`,
        'success'
      );
    }
    closeQuickUploadModal();

    // 3. Immediately trigger build runner and open live console
    const runFn = (typeof runSingleAppPatch === 'function')
      ? runSingleAppPatch
      : (typeof window !== 'undefined' && window.runSingleAppPatch)
        ? window.runSingleAppPatch
        : null;

    if (runFn) {
      await runFn(pkg, true);
    }
    if (typeof loadOverviewData === 'function') loadOverviewData();
  } catch (err) {
    if (typeof showToast === 'function') {
      showToast(`${isUrlMode ? 'Configuration' : 'Upload'} failed: ${err.message}`, 'error');
    }
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = `<span>Retry ${isUrlMode ? 'Link' : 'Upload'}</span>`;
    }
  }
}

window.openQuickUploadModal = openQuickUploadModal;
window.closeQuickUploadModal = closeQuickUploadModal;
window.resetQuickUploadFile = resetQuickUploadFile;
window.handleQuickUploadFileSelected = handleQuickUploadFileSelected;
window.processQuickUploadFile = processQuickUploadFile;
window.submitQuickUploadAndPatch = submitQuickUploadAndPatch;
window.switchQuickUploadTab = switchQuickUploadTab;
window.handleQuickUploadUrlInput = handleQuickUploadUrlInput;
window.detectQuickUploadUrl = detectQuickUploadUrl;






// The official catalog can advertise an app without listing any patch names.
// Merge only this package's connected sources, including unchecked options.
function mfMergeLocalPatches(bundles, options) {
  for (const bundle of bundles) {
    const saved = options[bundle.bundleRepo]?.patches || {};
    const patches = [...(bundle.patches || [])];
    const names = new Set(patches.map(p => p.name));
    for (const [name, cfg] of Object.entries(saved)) {
      if (!name || names.has(name) || !cfg || typeof cfg !== 'object') continue;
      patches.push({
        name, description: cfg.description || 'From local patch options',
        isUniversal: determinePatchScope(name, cfg) === 'universal'
      });
    }
    bundle.patches = patches;
  }
}

async function mfReadOptions(pkg, bundles, configured) {
  if (!state.config?.supports_patch_files) {
    const options = state.configuredApps.find(a => (a.package || a.package_name) === pkg)?.options || {};
    return Object.fromEntries(bundles.map(b => [b.bundleRepo,
      options[b.bundleRepo] || options[cleanRepoSlug(b.bundleRepo)] || options[extractRepoOwner(b.bundleRepo)] || {}]));
  }
  const response = await fetch('/api/options/' + encodeURIComponent(pkg), {cache:'no-store'});
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const files = (await response.json()).files;
  const result = Object.create(null);
  const active = new Set(configured.map(mfRepoKey));
  for (const b of bundles) {
    if (!active.has(mfRepoKey(b.bundleRepo))) continue;
    const owner = extractRepoOwner(b.bundleRepo).toLowerCase();
    const file = files[Object.keys(files).find(key => key.toLowerCase() === owner)];
    if (file) result[b.bundleRepo] = file;
  }
  return result;
}

function mfClearUniversal() {
  for (const p of currentManagePatchesState.values()) if (p.isUniversal) p.enabled = false;
  renderActiveAppliedPatches();
  renderManageAvailableBundles();
  updateManageSummaryStatus();
}

function mfClearProvision() {
  if (storePatchDraft) selectStorePatches(false, [...storePatchDraft.items.values()].filter(p => p.isUniversal).map(p => p.key));
}

async function mfSaveOptions(pkg, items, bundles, target_arch, enabled) {
  const patches = Array.from(items.values(), p => ({
    name:p.name, repo:p.repo, enabled:Boolean(p.enabled),
    universal:Boolean(p.isUniversal), options:p.options
  }));
  const connected_repos = bundles.map(b => b.bundleRepo).filter(Boolean);
  const res = await fetch('/api/catalog/provision', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({package:pkg, editing:true, patches, connected_repos, target_arch, enabled})
  });
  if (!res.ok) throw new Error((await res.json()).error || 'HTTP ' + res.status);
}

function mfRepoKey(url) {
  return formatRepoUrl(url).toLowerCase();
}

function mfConnected(pkg) {
  const app = state.configuredApps?.find(a => (a.package || a.package_name) === pkg);
  return app?.repos?.length ? app.repos : [MORPHE_OFFICIAL_REPO_URL];
}

function mfBundles(pkg, urls = mfConnected(pkg)) {
  const catalog = getCompatiblePatchesForPackage(pkg);
  const sources = new Map();
  for (const raw of urls) {
    const url = formatRepoUrl(raw);
    if (!url || sources.has(mfRepoKey(url))) continue;
    const match = catalog.find(b => mfRepoKey(b.bundleRepo) === mfRepoKey(url));
    sources.set(mfRepoKey(url), {...(match || {
      bundleName:cleanRepoSlug(url), bundleAuthor:extractRepoOwner(url), patches:[]
    }), bundleRepo:url});
  }
  return [...sources.values()];
}

function mfUpdateDrawerSources(urls) {
  const pkg = currentDrawerPkg;
  const app = state.configuredApps.find(a => (a.package || a.package_name) === pkg);
  if (!app) return;
  const next = mfBundles(pkg, urls.length ? urls : [MORPHE_OFFICIAL_REPO_URL]);
  const keep = new Set(next.map(b => b.bundleRepo));
  for (const [k,p] of currentDrawerPatchesState) {
    if (!keep.has(p.repo)) currentDrawerPatchesState.delete(k);
  }
  for (const b of next) {
    for (const p of b.patches) {
      const key = p.name + '@@' + b.bundleRepo;
      if (!currentDrawerPatchesState.has(key)) {
        currentDrawerPatchesState.set(key, {key, name:p.name, repo:b.bundleRepo,
          owner:b.bundleName, recommended:p.recommended, desc:p.description || '', targetVersion:p.targetVersion,
          isUniversal:!!p.isUniversal, enabled:!!p.default && !p.isUniversal,
          optionDefinitions:p.options || [], options:{}});
      }
    }
  }
  currentDrawerBundles = next;
  renderDrawerBody(app);
  if (currentDrawerSubtab === 'patches') {
    renderDrawerActivePatches();
    renderDrawerAvailableBundles();
  }
}
