// options.js - Settings Page Logic

// Default Settings
const DEFAULT_SETTINGS = {
    debugMode: false,
    debugAllDetections: false,
    debugForceFullFetch: false,
    errorNotification: false,
    minPixelCount: 250000,
    minImageSize: 200,
    showAnalyzingBadge: true,
    analyzeEverywhere: false,
    excludedSites: [],
    // ベンダー抑制の既定は持たない（REQ-2.1）。ユーザーが明示的に追加した
    // ときだけ効かせる。
    // settings_loader.js の DEFAULT_SETTINGS と同じ値にする（両方の既定が
    // 食い違うと、初回起動とページ側で挙動が変わる）。
    ignoredMetadataKeys: [],
    ignoredSoftware: [],
    downloaderFolderMode: 'id_pageTitle',
    downloaderBaseFolder: 'AI_Meta_Viewer',
    downloaderUseRoot: false,
    modalWidth: 600,
    modalHeight: 500,
    modalX: 'center',
    modalY: 'center',
    enableMetadataEditing: false,
    enableExperimentalWriting: false,
    advancedModeEnabled: false,
    disableScanner: false,
    sectionDefaultOpenNegative: false,
    sectionDefaultOpenGenSettings: false,
    sectionDefaultOpenCharPrompts: false,
    sectionDefaultOpenCharUndesired: false,
    sectionDefaultOpenNovelaiParams: false,
    sectionDefaultOpenRawComment: false,
    sectionDefaultOpenWorkflow: false,
    sectionDefaultOpenOther: false,
    version: chrome.runtime.getManifest().version
};

// 旧既定の抑制リスト。保存済み設定がこれと完全に一致する場合だけ、
// 抑制なしの新しい既定へ移行する（ユーザーが編集したリストは触らない）。
// 同じ処理が settings_loader.js にもある（content script 側はこのページを
// 読み込まないため）。どちらかを変えるときは必ず両方を揃えること。
const LEGACY_DEFAULT_SUPPRESSION = Object.freeze({
    ignoredMetadataKeys: Object.freeze(['XML:com.adobe.xmp']),
    ignoredSoftware: Object.freeze([
        'Adobe Photoshop', 'Adobe ImageReady', 'Celsys Studio Tool', 'GIMP', 'Paint.NET',
    ]),
});

function sameStringSet(value, expected) {
    if (!Array.isArray(value) || value.length !== expected.length) return false;
    const remaining = value.slice();
    for (const item of expected) {
        const index = remaining.indexOf(item);
        if (index < 0) return false;
        remaining.splice(index, 1);
    }
    return remaining.length === 0;
}

// 抑制リストの移行は一度だけ適用する（settings_loader.js と同じ規則・同じ印）。
const SUPPRESSION_MIGRATION_VERSION = 2;

/**
 * 旧既定値のままの保存済み抑制リストを新しい既定（抑制なし）へ移行する。
 * 移行済みの設定はそのまま返す（明示保存した値は触らない）。
 * @param {Object} settings - chrome.storage から読んだ設定
 * @returns {Object} 移行後の設定
 */
function migrateLegacyDefaultSettings(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return settings;
    if (Number(settings.suppressionDefaultsMigrated) >= SUPPRESSION_MIGRATION_VERSION) return settings;
    const migrated = { ...settings, suppressionDefaultsMigrated: SUPPRESSION_MIGRATION_VERSION };
    for (const key of Object.keys(LEGACY_DEFAULT_SUPPRESSION)) {
        if (sameStringSet(migrated[key], LEGACY_DEFAULT_SUPPRESSION[key])) migrated[key] = [];
    }
    return migrated;
}

// Level 1（全検知デバッグ）と Level 2（強制フル取得）は排他。
// Level 2 は Level 1 を含むため、両方を同時に有効にはしない。
function normalizeDebugLevels(settings) {
    const forceFullFetch = settings && settings.debugForceFullFetch === true;
    return {
        debugForceFullFetch: forceFullFetch,
        debugAllDetections: forceFullFetch ? false : Boolean(settings && settings.debugAllDetections === true),
    };
}

// DOM Elements
const debugModeCheckbox = document.getElementById('debugMode');
const debugAllDetectionsCheckbox = document.getElementById('debugAllDetections');
const debugForceFullFetchCheckbox = document.getElementById('debugForceFullFetch');
const errorNotificationCheckbox = document.getElementById('errorNotification');
const minPixelCountInput = document.getElementById('minPixelCount');
const minImageSizeInput = document.getElementById('minImageSize');
const showAnalyzingBadgeCheckbox = document.getElementById('showAnalyzingBadge');
const analyzeEverywhereCheckbox = document.getElementById('analyzeEverywhere');
const disableScannerCheckbox = document.getElementById('disableScanner');
const excludedSitesTextarea = document.getElementById('excludedSites');
const ignoredMetadataKeysTextarea = document.getElementById('ignoredMetadataKeys');
const ignoredSoftwareTextarea = document.getElementById('ignoredSoftware');
const saveBtn = document.getElementById('saveBtn');
const resetBtn = document.getElementById('resetBtn');
const clearCacheBtn = document.getElementById('clearCache');
const clearAllDataBtn = document.getElementById('clearAllData');
const statusMessage = document.getElementById('statusMessage');
const downloaderFolderModeSelect = document.getElementById('downloaderFolderMode');
const downloaderBaseFolderInput = document.getElementById('downloaderBaseFolder');
const downloaderUseRootCheckbox = document.getElementById('downloaderUseRoot');
const baseFolderContainer = document.getElementById('baseFolderContainer');
const sectionDefaultOpenNegativeCheckbox = document.getElementById('sectionDefaultOpenNegative');
const sectionDefaultOpenGenSettingsCheckbox = document.getElementById('sectionDefaultOpenGenSettings');
const sectionDefaultOpenCharPromptsCheckbox = document.getElementById('sectionDefaultOpenCharPrompts');
const sectionDefaultOpenCharUndesiredCheckbox = document.getElementById('sectionDefaultOpenCharUndesired');
const sectionDefaultOpenNovelaiParamsCheckbox = document.getElementById('sectionDefaultOpenNovelaiParams');
const sectionDefaultOpenRawCommentCheckbox = document.getElementById('sectionDefaultOpenRawComment');
const sectionDefaultOpenWorkflowCheckbox = document.getElementById('sectionDefaultOpenWorkflow');
const sectionDefaultOpenOtherCheckbox = document.getElementById('sectionDefaultOpenOther');

// Window & Interaction Elements
const modalWidthInput = document.getElementById('modalWidth');
const modalHeightInput = document.getElementById('modalHeight');
const currentPosSpan = document.getElementById('currentPos');
const resetWindowBtn = document.getElementById('resetWindowBtn');
const enableMetadataEditingCheckbox = document.getElementById('enableMetadataEditing');
const enableExperimentalWritingCheckbox = document.getElementById('enableExperimentalWriting');
const advancedSection = document.getElementById('advancedSection');
const versionDisplay = document.getElementById('versionDisplay');

// Data Statistics Elements
const cacheItemCountSpan = document.getElementById('cacheItemCount');
const storageUsageSpan = document.getElementById('storageUsage');
const blockListCountSpan = document.getElementById('blockListCount');
const statisticsErrorDiv = document.getElementById('statisticsError');

/**
 * オプション画面拡張クラス
 * データ統計表示と全データクリア機能を管理
 */
class OptionsPageEnhancer {
    /**
     * データ統計を表示する
     */
    static async displayDataStatistics() {
        try {
            const response = await chrome.runtime.sendMessage({ action: 'getDataStatistics' });

            if (response && response.success) {
                this.updateUI(response.statistics);
                this.hideStatisticsError();
            } else {
                const errorMsg = response?.error || 'Failed to retrieve data statistics';
                this.showStatisticsError(errorMsg);
            }
        } catch (error) {
            this.showStatisticsError(`Error retrieving statistics: ${error.message}`);
        }
    }

    /**
     * 全データクリアハンドラ
     */
    static async handleClearAllData() {
        if (!confirm(chrome.i18n.getMessage('confirmClearAllData') || 'Are you sure you want to clear all extension data? This action cannot be undone.')) {
            return;
        }

        try {
            const response = await chrome.runtime.sendMessage({ action: 'clearAllData' });

            if (response && response.success) {
                const clearedItems = response.clearedItems;
                const totalCleared = clearedItems.persistentCache + clearedItems.rangeBlockList + clearedItems.contentScriptCaches;

                showStatus(
                    chrome.i18n.getMessage('msgAllDataCleared') ||
                    `All data cleared successfully! Removed ${totalCleared} items (Cache: ${clearedItems.persistentCache}, Block List: ${clearedItems.rangeBlockList}, Content Scripts: ${clearedItems.contentScriptCaches})`,
                    'success'
                );

                // 統計を即座に更新
                await this.displayDataStatistics();
            } else {
                const errorMsg = response?.error || 'Failed to clear all data';
                showStatus(
                    chrome.i18n.getMessage('msgAllDataClearFailed') ||
                    `Failed to clear all data: ${errorMsg}`,
                    'error'
                );
            }
        } catch (error) {
            showStatus(
                chrome.i18n.getMessage('msgAllDataClearFailed') ||
                `Failed to clear all data: ${error.message}`,
                'error'
            );
        }
    }

    /**
     * UI更新
     * @param {Object} statistics - データ統計
     */
    static updateUI(statistics) {
        if (cacheItemCountSpan) {
            cacheItemCountSpan.textContent = statistics.persistentCache.itemCount.toLocaleString();
        }

        if (storageUsageSpan) {
            const usage = statistics.persistentCache.storageUsage;
            const usageText = usage > 0 ? this.formatBytes(usage) : 'Unknown';
            storageUsageSpan.textContent = usageText;
        }

        if (blockListCountSpan) {
            blockListCountSpan.textContent = statistics.rangeBlockList.domainCount.toLocaleString();
        }
    }

    /**
     * バイト数を人間が読みやすい形式にフォーマット
     * @param {number} bytes - バイト数
     * @returns {string} フォーマットされた文字列
     */
    static formatBytes(bytes) {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    /**
     * 統計エラーを表示
     * @param {string} message - エラーメッセージ
     */
    static showStatisticsError(message) {
        if (statisticsErrorDiv) {
            statisticsErrorDiv.textContent = message;
            statisticsErrorDiv.style.display = 'block';
        }
    }

    /**
     * 統計エラーを非表示
     */
    static hideStatisticsError() {
        if (statisticsErrorDiv) {
            statisticsErrorDiv.style.display = 'none';
        }
    }
}

// Apply i18n texts
function applyI18n() {
    document.querySelectorAll('[data-i18n]').forEach(element => {
        const key = element.getAttribute('data-i18n');
        const message = chrome.i18n.getMessage(key);
        if (message) {
            element.innerHTML = message;
        }
    });

    document.querySelectorAll('[data-i18n-placeholder]').forEach(element => {
        const key = element.getAttribute('data-i18n-placeholder');
        const message = chrome.i18n.getMessage(key);
        if (message) {
            element.placeholder = message;
        }
    });
}

// 片方を有効にしたらもう片方は解除し、Level 2 が有効な間は Level 1 を無効化して
// 「Level 2 が Level 1 を含む」ことを UI でも表す。
function syncDebugLevelInputs(changed) {
    if (!debugAllDetectionsCheckbox || !debugForceFullFetchCheckbox) return;
    if (changed === 'level1' && debugAllDetectionsCheckbox.checked) {
        debugForceFullFetchCheckbox.checked = false;
    }
    if (changed === 'level2' && debugForceFullFetchCheckbox.checked) {
        debugAllDetectionsCheckbox.checked = false;
    }
    debugAllDetectionsCheckbox.disabled = debugForceFullFetchCheckbox.checked === true;
    const item = typeof debugAllDetectionsCheckbox.closest === 'function'
        ? debugAllDetectionsCheckbox.closest('.setting-item')
        : null;
    if (item && item.classList) item.classList.toggle('setting-item-muted', debugAllDetectionsCheckbox.disabled);
}

// 排他の配線はページ初期化の他の処理から独立させる。options.js は body 末尾で
// 読み込まれるため要素は揃っており、ここで配線すれば初期化の途中で例外が出ても
// 「Level 1 と Level 2 が同時に ON」という状態にはできない。
function attachDebugLevelExclusivity() {
    if (!debugAllDetectionsCheckbox || !debugForceFullFetchCheckbox) return;
    if (!debugAllDetectionsCheckbox.__aiMetaViewerLevelWired) {
        debugAllDetectionsCheckbox.__aiMetaViewerLevelWired = true;
        debugAllDetectionsCheckbox.addEventListener('change', () => syncDebugLevelInputs('level1'));
        debugForceFullFetchCheckbox.addEventListener('change', () => syncDebugLevelInputs('level2'));
    }
    syncDebugLevelInputs();
}

if (typeof document !== 'undefined' && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attachDebugLevelExclusivity);
} else {
    attachDebugLevelExclusivity();
}

// Load settings
async function loadSettings() {
    applyI18n(); // Apply translations first

    const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
    const settings = migrateLegacyDefaultSettings(stored);
    // 移行を一度だけにするため、印を保存しておく。
    if (settings !== stored && settings.suppressionDefaultsMigrated &&
        Number(stored.suppressionDefaultsMigrated) !== settings.suppressionDefaultsMigrated) {
        try {
            await chrome.storage.sync.set({ suppressionDefaultsMigrated: settings.suppressionDefaultsMigrated });
        } catch (error) {
            // 保存できなくてもこの読み込みは移行後の値を使う。
        }
    }

    if (debugModeCheckbox) debugModeCheckbox.checked = settings.debugMode;
    const debugLevels = normalizeDebugLevels(settings);
    if (debugAllDetectionsCheckbox) debugAllDetectionsCheckbox.checked = debugLevels.debugAllDetections;
    if (debugForceFullFetchCheckbox) debugForceFullFetchCheckbox.checked = debugLevels.debugForceFullFetch;
    syncDebugLevelInputs();
    if (errorNotificationCheckbox) errorNotificationCheckbox.checked = settings.errorNotification;
    if (minPixelCountInput) minPixelCountInput.value = settings.minPixelCount;
    if (minImageSizeInput) minImageSizeInput.value = settings.minImageSize;
    if (showAnalyzingBadgeCheckbox) showAnalyzingBadgeCheckbox.checked = settings.showAnalyzingBadge;
    if (analyzeEverywhereCheckbox) analyzeEverywhereCheckbox.checked = settings.analyzeEverywhere;
    if (disableScannerCheckbox) disableScannerCheckbox.checked = settings.disableScanner;
    if (excludedSitesTextarea) excludedSitesTextarea.value = settings.excludedSites.join('\n');
    if (ignoredMetadataKeysTextarea) ignoredMetadataKeysTextarea.value = settings.ignoredMetadataKeys.join('\n');
    if (ignoredSoftwareTextarea) ignoredSoftwareTextarea.value = settings.ignoredSoftware.join('\n');
    if (downloaderFolderModeSelect) downloaderFolderModeSelect.value = settings.downloaderFolderMode;
    if (downloaderBaseFolderInput) downloaderBaseFolderInput.value = settings.downloaderBaseFolder || '';
    if (downloaderUseRootCheckbox) {
        downloaderUseRootCheckbox.checked = settings.downloaderUseRoot;
        updateBaseFolderVisibility();
    }
    if (sectionDefaultOpenNegativeCheckbox) sectionDefaultOpenNegativeCheckbox.checked = settings.sectionDefaultOpenNegative;
    if (sectionDefaultOpenGenSettingsCheckbox) sectionDefaultOpenGenSettingsCheckbox.checked = settings.sectionDefaultOpenGenSettings;
    if (sectionDefaultOpenCharPromptsCheckbox) sectionDefaultOpenCharPromptsCheckbox.checked = settings.sectionDefaultOpenCharPrompts;
    if (sectionDefaultOpenCharUndesiredCheckbox) sectionDefaultOpenCharUndesiredCheckbox.checked = settings.sectionDefaultOpenCharUndesired;
    if (sectionDefaultOpenNovelaiParamsCheckbox) sectionDefaultOpenNovelaiParamsCheckbox.checked = settings.sectionDefaultOpenNovelaiParams;
    if (sectionDefaultOpenRawCommentCheckbox) sectionDefaultOpenRawCommentCheckbox.checked = settings.sectionDefaultOpenRawComment;
    if (sectionDefaultOpenWorkflowCheckbox) sectionDefaultOpenWorkflowCheckbox.checked = settings.sectionDefaultOpenWorkflow;
    if (sectionDefaultOpenOtherCheckbox) sectionDefaultOpenOtherCheckbox.checked = settings.sectionDefaultOpenOther;

    // Window & Interaction
    if (modalWidthInput) modalWidthInput.value = settings.modalWidth;
    if (modalHeightInput) modalHeightInput.value = settings.modalHeight;
    if (currentPosSpan) {
        if (settings.modalX === 'center') {
            currentPosSpan.textContent = 'Centered';
        } else {
            currentPosSpan.textContent = `X:${Math.round(settings.modalX)}, Y:${Math.round(settings.modalY)}`;
        }
    }
    if (enableMetadataEditingCheckbox) enableMetadataEditingCheckbox.checked = settings.enableMetadataEditing;
    if (enableExperimentalWritingCheckbox) enableExperimentalWritingCheckbox.checked = settings.enableExperimentalWriting;

    // Advanced Mode
    if (advancedSection) {
        advancedSection.style.display = settings.advancedModeEnabled ? 'block' : 'none';
    }
    let applicationVersion = DEFAULT_SETTINGS.version;
    try {
        const manifest = chrome.runtime.getManifest();
        if (manifest && typeof manifest.version === 'string' && manifest.version.length > 0) {
            applicationVersion = manifest.version;
        }
    } catch (error) {
        // manifest取得不能時は既定の製品versionを表示する。
    }
    if (versionDisplay) versionDisplay.textContent = 'v' + applicationVersion;

    // データ統計を表示
    await OptionsPageEnhancer.displayDataStatistics();
}

// Save settings
async function saveSettings() {
    const excludedSites = excludedSitesTextarea ? excludedSitesTextarea.value
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0) : [];

    const ignoredMetadataKeys = ignoredMetadataKeysTextarea ? ignoredMetadataKeysTextarea.value
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0) : [];

    const ignoredSoftware = ignoredSoftwareTextarea ? ignoredSoftwareTextarea.value
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0) : [];

    const settings = {
        debugMode: debugModeCheckbox ? debugModeCheckbox.checked : false,
        ...normalizeDebugLevels({
            debugAllDetections: debugAllDetectionsCheckbox ? debugAllDetectionsCheckbox.checked : false,
            debugForceFullFetch: debugForceFullFetchCheckbox ? debugForceFullFetchCheckbox.checked : false,
        }),
        errorNotification: errorNotificationCheckbox ? errorNotificationCheckbox.checked : false,
        minPixelCount: parseInt(minPixelCountInput ? minPixelCountInput.value : '250000', 10) || 250000,
        minImageSize: parseInt(minImageSizeInput ? minImageSizeInput.value : '200', 10) || 200,
        showAnalyzingBadge: showAnalyzingBadgeCheckbox ? showAnalyzingBadgeCheckbox.checked : true,
        analyzeEverywhere: analyzeEverywhereCheckbox ? analyzeEverywhereCheckbox.checked : false,
        disableScanner: disableScannerCheckbox ? disableScannerCheckbox.checked : false,
        excludedSites: excludedSites,
        ignoredMetadataKeys: ignoredMetadataKeys,
        ignoredSoftware: ignoredSoftware,
        downloaderFolderMode: downloaderFolderModeSelect ? downloaderFolderModeSelect.value : 'pageTitle',
        downloaderBaseFolder: downloaderBaseFolderInput ? downloaderBaseFolderInput.value.trim() : 'AI_Meta_Viewer',
        downloaderUseRoot: downloaderUseRootCheckbox ? downloaderUseRootCheckbox.checked : false,
        sectionDefaultOpenNegative: sectionDefaultOpenNegativeCheckbox ? sectionDefaultOpenNegativeCheckbox.checked : false,
        sectionDefaultOpenGenSettings: sectionDefaultOpenGenSettingsCheckbox ? sectionDefaultOpenGenSettingsCheckbox.checked : false,
        sectionDefaultOpenCharPrompts: sectionDefaultOpenCharPromptsCheckbox ? sectionDefaultOpenCharPromptsCheckbox.checked : false,
        sectionDefaultOpenCharUndesired: sectionDefaultOpenCharUndesiredCheckbox ? sectionDefaultOpenCharUndesiredCheckbox.checked : false,
        sectionDefaultOpenNovelaiParams: sectionDefaultOpenNovelaiParamsCheckbox ? sectionDefaultOpenNovelaiParamsCheckbox.checked : false,
        sectionDefaultOpenRawComment: sectionDefaultOpenRawCommentCheckbox ? sectionDefaultOpenRawCommentCheckbox.checked : false,
        sectionDefaultOpenWorkflow: sectionDefaultOpenWorkflowCheckbox ? sectionDefaultOpenWorkflowCheckbox.checked : false,
        sectionDefaultOpenOther: sectionDefaultOpenOtherCheckbox ? sectionDefaultOpenOtherCheckbox.checked : false,
        modalWidth: parseInt(modalWidthInput ? modalWidthInput.value : '600', 10) || 600,
        modalHeight: parseInt(modalHeightInput ? modalHeightInput.value : '500', 10) || 500,
        enableMetadataEditing: enableMetadataEditingCheckbox ? enableMetadataEditingCheckbox.checked : false,
        enableExperimentalWriting: enableExperimentalWritingCheckbox ? enableExperimentalWritingCheckbox.checked : false,
        advancedModeEnabled: advancedSection ? (advancedSection.style.display !== 'none') : false
    };

    // Validation
    if (settings.minPixelCount < 10000) {
        showStatus(chrome.i18n.getMessage('errorMinPixelCount'), 'error');
        return;
    }

    try {
        await chrome.storage.sync.set(settings);

        // Notify Background script
        chrome.runtime.sendMessage({ action: 'settingsUpdated', settings: settings });

        // Notify active tabs (excluding extension pages)
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        for (const tab of tabs) {
            if (tab.url && !tab.url.startsWith('chrome-extension://')) {
                try {
                    await chrome.tabs.sendMessage(tab.id, { action: 'settingsUpdated', settings: settings });
                } catch (e) {
                    // Ignore errors for tabs where content script is not injected
                }
            }
        }

        showStatus(chrome.i18n.getMessage('msgSaved'), 'success');
    } catch (error) {
        showStatus(chrome.i18n.getMessage('msgSaveFailed') + error.message, 'error');
    }
}

// Reset to defaults
async function resetSettings() {
    if (!confirm(chrome.i18n.getMessage('confirmReset'))) {
        return;
    }

    try {
        await chrome.storage.sync.set(DEFAULT_SETTINGS);
        await loadSettings();
        showStatus(chrome.i18n.getMessage('msgReset'), 'success');

        // Notify Background script
        chrome.runtime.sendMessage({ action: 'settingsUpdated', settings: DEFAULT_SETTINGS });
    } catch (error) {
        showStatus(chrome.i18n.getMessage('msgResetFailed') + error.message, 'error');
    }
}

// Clear cache
async function clearCache() {
    if (!confirm(chrome.i18n.getMessage('confirmClearCache'))) {
        return;
    }

    try {
        const response = await chrome.runtime.sendMessage({ action: 'clearCache' });

        if (response && response.success) {
            showStatus(chrome.i18n.getMessage('msgCacheCleared'), 'success');
            // 統計を更新
            await OptionsPageEnhancer.displayDataStatistics();
        } else {
            showStatus(chrome.i18n.getMessage('msgCacheClearFailed'), 'error');
        }
    } catch (error) {
        showStatus(chrome.i18n.getMessage('msgCacheClearFailed') + error.message, 'error');
    }
}

// Show status message
function showStatus(message, type = 'success') {
    if (!statusMessage) return;

    statusMessage.textContent = message;
    statusMessage.className = `status-message ${type} show`;

    setTimeout(() => {
        statusMessage.classList.remove('show');
    }, 3000);
}

// Update base folder input visibility/enabled state
function updateBaseFolderVisibility() {
    if (!downloaderUseRootCheckbox || !baseFolderContainer) return;

    if (downloaderUseRootCheckbox.checked) {
        baseFolderContainer.style.opacity = '0.5';
        baseFolderContainer.style.pointerEvents = 'none';
        if (downloaderBaseFolderInput) downloaderBaseFolderInput.disabled = true;
    } else {
        baseFolderContainer.style.opacity = '1';
        baseFolderContainer.style.pointerEvents = 'auto';
        if (downloaderBaseFolderInput) downloaderBaseFolderInput.disabled = false;
    }
}

// Event Listeners
document.addEventListener('DOMContentLoaded', () => {
    attachDebugLevelExclusivity();
    loadSettings();

    if (saveBtn) saveBtn.addEventListener('click', saveSettings);
    if (resetBtn) resetBtn.addEventListener('click', resetSettings);
    if (clearCacheBtn) clearCacheBtn.addEventListener('click', clearCache);
    if (clearAllDataBtn) clearAllDataBtn.addEventListener('click', () => OptionsPageEnhancer.handleClearAllData());

    if (minPixelCountInput) {
        minPixelCountInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') {
                saveSettings();
            }
        });
    }

    if (downloaderUseRootCheckbox) {
        downloaderUseRootCheckbox.addEventListener('change', updateBaseFolderVisibility);
    }

    // Reset Window Click
    if (resetWindowBtn) {
        resetWindowBtn.addEventListener('click', () => {
            const updates = {
                modalWidth: DEFAULT_SETTINGS.modalWidth,
                modalHeight: DEFAULT_SETTINGS.modalHeight,
                modalX: DEFAULT_SETTINGS.modalX,
                modalY: DEFAULT_SETTINGS.modalY
            };
            chrome.storage.sync.set(updates, () => {
                if (modalWidthInput) modalWidthInput.value = DEFAULT_SETTINGS.modalWidth;
                if (modalHeightInput) modalHeightInput.value = DEFAULT_SETTINGS.modalHeight;
                if (currentPosSpan) currentPosSpan.textContent = 'Centered';
                showStatus('Window reset to defaults', 'success');
            });
        });
    }

    // Secret version clicking logic
    let versionClicks = 0;
    if (versionDisplay) {
        versionDisplay.addEventListener('click', () => {
            versionClicks++;
            if (versionClicks >= 5) {
                if (advancedSection) {
                    advancedSection.style.display = 'block';
                    showStatus('🔥 Advanced Settings Unlocked!', 'success');
                    // 保存もしておく
                    chrome.storage.sync.set({ advancedModeEnabled: true });
                }
            }
        });
    }
});

// テスト用エクスポート（既存の ui.js / comfyui_parser.js と同じ方針）
if (typeof window !== 'undefined') {
    window.normalizeDebugLevels = normalizeDebugLevels;
    window.syncDebugLevelInputs = syncDebugLevelInputs;
    window.attachDebugLevelExclusivity = attachDebugLevelExclusivity;
}
