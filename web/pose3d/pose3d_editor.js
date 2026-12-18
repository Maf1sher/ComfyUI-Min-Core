// Facade combining the shared scene core, the node camera preview, and the
// optional dedicated editor window. Exports keep the old module entry path.
import { Pose3DCore, solveTwoBone, DEFAULT_FOV, MIN_FOV, MAX_FOV, validFov, validCameraView } from './core/pose3d_core.js';
import { Pose3DViewport } from './views/viewport.js';
import { Pose3DEditorWindow } from './views/editor_window.js';

export { solveTwoBone };

const STYLE_ID = 'mincore-pose3d-stylesheet';
let stylesInstalled = false;

function installStyles() {
    if (stylesInstalled || document.getElementById(STYLE_ID)) {
        stylesInstalled = true;
        return;
    }
    const link = document.createElement('link');
    link.id = STYLE_ID;
    link.rel = 'stylesheet';
    link.href = new URL('./pose3d.css', import.meta.url).href;
    document.head.appendChild(link);
    stylesInstalled = true;
}

export class Pose3DEditor {
    constructor(node, root) {
        installStyles();
        this.node = node;
        this.root = root;
        this.core = new Pose3DCore(node);
        this.window = null;
        this.actions = [];
        this._cleanups = [];
        this._unsubs = [];
        this.importing = false;
        this.samImportJob = null;
        this.abort = new AbortController();
        this.preview = null;
        this.previewStatus = null;
        this.previewHost = null;

        this.buildPreviewDom();
        this.preview = new Pose3DViewport({
            host: this.previewHost,
            core: this.core,
            mode: 'preview',
            preserveDrawingBuffer: true,
        });
        this.core.captureRenderer = this.preview.renderer;

        this._unsubs.push(this.core.on('status', text => {
            if (!this.core.disposed) this.setPreviewStatus(text ?? '');
        }));
        for (const event of ['loading', 'ui', 'settings', 'camera']) {
            this._unsubs.push(this.core.on(event, () => {
                if (this.core.disposed) return;
                if (event === 'loading' || event === 'ui') this.updatePreviewUi();
                this.syncCameraControls();
            }));
        }
        for (const name of ['pointerdown', 'wheel']) {
            this.root.addEventListener(name, event => event.stopPropagation(), { signal: this.abort.signal });
        }

        this.core.load();
        this.ready?.catch?.(() => {});
        this.updatePreviewUi();
        this.syncCameraControls();
    }

    get ready() {
        return this.core.ready;
    }

    get loading() {
        return this.core.loading;
    }

    get disposed() {
        return this.core.disposed;
    }

    get bodies() {
        return this.core.bodies;
    }

    get regionRevision() {
        return this.core.regionRevision;
    }

    buildPreviewDom() {
        const root = this.root;
        root.replaceChildren();
        root.style.cssText = 'width:100%;height:100%;min-height:280px;display:flex;flex-direction:column;gap:5px;background:#292929;color:#ddd;padding:6px;box-sizing:border-box;font:12px sans-serif;overflow:hidden;';

        const bar = document.createElement('div');
        bar.className = 'mcore-p3d-preview-bar';
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'mcore-p3d-open-button';
        open.textContent = 'Open 3D Editor';
        open.title = 'Open the full 3D editor in a separate window';
        open.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            this.openWindow();
        }, { signal: this.abort.signal });
        this.openButton = open;
        const status = document.createElement('div');
        status.className = 'mcore-p3d-preview-status';
        status.setAttribute('role', 'status');
        this.previewStatus = status;
        bar.append(open, status);
        root.append(bar);

        this.buildCameraControls();

        const host = document.createElement('div');
        host.className = 'mcore-p3d-preview-host';
        this.previewHost = host;
        root.append(host);

        const hint = document.createElement('div');
        hint.className = 'mcore-p3d-preview-hint';
        hint.textContent = 'Output camera: left drag orbit · right drag pan · wheel zoom';
        host.append(hint);
    }

    buildCameraControls() {
        const cameraBar = this.cameraBar = document.createElement('div');
        cameraBar.className = 'mcore-p3d-preview-camera';

        const fovLabel = document.createElement('label');
        fovLabel.className = 'mcore-p3d-preview-fov';
        fovLabel.textContent = 'FOV';
        fovLabel.title = 'Vertical output camera field of view in degrees (preview and all outputs)';
        const slider = this.fovSlider = document.createElement('input');
        slider.type = 'range';
        slider.min = String(MIN_FOV);
        slider.max = String(MAX_FOV);
        slider.step = '1';
        slider.value = String(DEFAULT_FOV);
        slider.setAttribute('aria-label', 'Output camera FOV slider');
        const input = this.fovInput = document.createElement('input');
        input.type = 'number';
        input.min = String(MIN_FOV);
        input.max = String(MAX_FOV);
        input.step = '1';
        input.value = String(DEFAULT_FOV);
        input.setAttribute('aria-label', 'Output camera FOV in degrees');
        fovLabel.append(slider, input, document.createTextNode('°'));
        cameraBar.append(fovLabel);

        const addCameraButton = (label, title, action) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.title = title;
            button.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                action();
            }, { signal: this.abort.signal });
            cameraBar.append(button);
            return button;
        };
        this.resetViewButton = addCameraButton('Reset view', 'Reset the output camera to the default framing', () => this.core.resetView());
        this.saveCameraButton = addCameraButton('Save view', 'Save current output camera position, look-at target and FOV (overwrite saved view)', () => this.core.saveCameraView());
        this.loadCameraButton = addCameraButton('Load view', 'Return the output camera to the saved position, look-at target and FOV', () => this.core.loadCameraView());

        for (const control of [slider, input]) {
            const signal = this.abort.signal;
            control.addEventListener('input', () => {
                if (control.value !== '' && validFov(Number(control.value))) this.core.setFov(Number(control.value));
            }, { signal });
            control.addEventListener('change', () => {
                const value = Number(control.value);
                if (control.value === '' || !validFov(value)) control.value = String(this.core.camera.fov);
                else this.core.setFov(value);
                this.syncCameraControls();
            }, { signal });
        }
        for (const name of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel', 'click', 'dblclick', 'contextmenu', 'input', 'change', 'keydown', 'keyup']) {
            cameraBar.addEventListener(name, event => event.stopPropagation(), { signal: this.abort.signal });
        }
        this.root.append(cameraBar);
    }

    syncCameraControls() {
        if (this.core.disposed) return;
        const loading = this.core.loading || this.core.disposed;
        const fov = String(this.core.camera.fov);
        if (this.fovSlider) {
            this.fovSlider.value = fov;
            this.fovSlider.disabled = loading;
        }
        if (this.fovInput) {
            if (document.activeElement !== this.fovInput) this.fovInput.value = fov;
            this.fovInput.disabled = loading;
        }
        if (this.resetViewButton) this.resetViewButton.disabled = loading;
        if (this.saveCameraButton) this.saveCameraButton.disabled = loading;
        if (this.loadCameraButton) this.loadCameraButton.disabled = loading || !validCameraView(this.core.savedCamera);
    }

    setPreviewStatus(text) {
        if (!this.previewStatus) return;
        this.previewStatus.textContent = text;
        this.previewStatus.title = text;
    }

    updatePreviewUi() {
        if (this.core.loading && !this.core.status) this.setPreviewStatus('Loading 3D scene…');
        else this.setPreviewStatus(this.core.status ?? '');
    }

    onResolutionChanged() {
        if (this.disposed) return;
        this.core.syncCameraAspect();
        this.core.emit('size');
        this.core.emit('render');
    }

    reload() {
        const promise = this.core.load();
        promise?.catch?.(() => {});
        return promise;
    }

    openWindow() {
        if (this.disposed) return null;
        if (this.window && !this.window.closed) {
            this.window.focus();
            return this.window;
        }
        try {
            this.window = new Pose3DEditorWindow(this);
        } catch (error) {
            console.error('[Min-Core] Cannot open the 3D editor window.', error);
            this.setStatus(`Cannot open the 3D editor window: ${error.message}`);
            return null;
        }
        return this.window;
    }

    closeWindow() {
        if (this.window && !this.window.closed) this.window.close();
    }

    addToolbarAction(action) {
        this.actions.push(action);
        this.window?.addActionButton(action);
        this.notifyUiChanged();
        return action;
    }

    notifyUiChanged() {
        if (!this.disposed) this.core.emit('ui');
    }

    setStatus(text) {
        this.core.setStatus(text);
    }

    onDispose(callback) {
        if (this.core.disposed) {
            try {
                callback();
            } catch {
                // ignore
            }
            return;
        }
        this._cleanups.push(callback);
    }

    widget(name) {
        return this.core.widget(name);
    }

    commit() {
        this.core.commit();
    }

    record() {
        this.core.record();
    }

    capture() {
        return this.core.capture();
    }

    captureRegionPainter() {
        return this.core.captureRegionPainter();
    }

    invalidateRegionPainter() {
        this.core.invalidateRegionPainter();
    }

    importPoses(people, options) {
        return this.core.importPoses(people, options);
    }

    dispose() {
        if (this.core.disposed) return;
        if (this.window) this.window.close();
        for (const callback of this._cleanups.splice(0)) {
            try {
                callback();
            } catch {
                // ignore
            }
        }
        for (const unsubscribe of this._unsubs.splice(0)) {
            try {
                unsubscribe();
            } catch {
                // ignore
            }
        }
        try {
            this.abort.abort();
        } catch {
            // ignore
        }
        try {
            this.preview?.dispose();
        } catch (error) {
            console.error('[Min-Core] Failed to dispose the 3D preview.', error);
        }
        this.core.dispose();
        try {
            this.root.replaceChildren();
        } catch {
            // ignore
        }
    }
}

export const Pose3DEditorUI = Pose3DEditor;
