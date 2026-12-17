// Dedicated floating editor window. All editing UI lives here; the node only
// renders a camera-orbit preview of the shared scene.
import * as T from '../vendor/three/three.module.min.js';
import { TransformControls } from '../vendor/three/TransformControls.js';
import { PoseLightControl } from '../util/pose_light_control.js';
import { PoseModelTree, PoseShapePanel } from '../util/pose_shape_control.js';
import { Pose3DViewport } from './viewport.js';
import { DEFAULT_FOV, MIN_FOV, MAX_FOV, validFov, validCameraView } from '../core/pose3d_core.js';
import { plainEditorKey, ownsWindowKey } from '../util/editor_keyboard.js';

const TOOL_ICONS = {
    rotate: ['M21 10a9 9 0 1 0-2.7 6.4', 'M21 3v7h-7'],
    translate: ['M12 3v18M3 12h18', 'M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3'],
    scale: ['M15 3h6v6M21 3l-7 7', 'M9 21H3v-6M3 21l7-7'],
    undo: ['M3 7v6h6', 'M21 17a9 9 0 0 0-15.5-6.5L3 13'],
    redo: ['M21 7v6h-6', 'M3 17a9 9 0 0 1 15.5-6.5L21 13'],
    cameraSave: ['M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12l4 4v12a2 2 0 0 1-2 2Z', 'M7 3v5h8V3', 'M7 21v-8h10v8'],
    cameraLoad: ['M3 3v6h6', 'M3 9a9 9 0 1 1 0 6', 'M8 11h2l1-2h3l1 2h2v6H8Z', 'M11 14a1.5 1.5 0 1 0 3 0 1.5 1.5 0 0 0-3 0'],
};

let windowZ = 2000;
const DEFAULT_INFO = 'Click joint / IK target / pole · W: move · E: rotate · R: scale · Left drag: orbit · Middle drag: pan · Scroll: zoom';

export class Pose3DEditorWindow {
    constructor(facade) {
        this.facade = facade;
        this.core = facade.core;
        this.node = facade.node;
        this.closed = false;
        this.abort = new AbortController();
        this.coreUnsubscribes = [];
        this.panels = new Map();
        this.transformTools = new Map();
        this.actionButtons = new Map();
        this.restoreFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

        try {
            this.buildDom();
            this.buildToolbar();
            this.buildViewport();
            this.bindCoreEvents();
            this.syncAll();
            this.focus();
        } catch (error) {
            try {
                this.close();
            } catch {
                // ignore cleanup errors
            }
            throw error;
        }
    }

    buildDom() {
        const root = this.root = document.createElement('div');
        root.className = 'mcore-p3d-window';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'false');
        root.setAttribute('aria-label', '3D Pose Editor Min');
        root.tabIndex = -1;

        const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
        const vh = window.innerHeight || document.documentElement.clientHeight || 800;
        const width = Math.max(480, Math.min(vw - 24, 1500));
        const height = Math.max(360, Math.min(vh - 24, 920));
        root.style.left = `${Math.max(0, Math.floor((vw - width) / 2))}px`;
        root.style.top = `${Math.max(0, Math.floor((vh - height) / 2))}px`;
        root.style.width = `${Math.floor(width)}px`;
        root.style.height = `${Math.floor(height)}px`;

        const header = this.header = document.createElement('div');
        header.className = 'mcore-p3d-header';
        const title = document.createElement('div');
        title.className = 'mcore-p3d-title';
        title.textContent = '3D Pose Editor Min';
        const subtitle = document.createElement('span');
        subtitle.className = 'mcore-p3d-subtitle';
        subtitle.textContent = this.node.title ? `— ${this.node.title}` : `#${this.node.id}`;
        title.append(subtitle);
        const headerActions = document.createElement('div');
        headerActions.className = 'mcore-p3d-header-actions';
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'mcore-p3d-close';
        close.title = 'Zamknij okno (Esc)';
        close.setAttribute('aria-label', 'Zamknij okno');
        close.textContent = '×';
        close.addEventListener('click', () => this.close(), { signal: this.abort.signal });
        headerActions.append(close);
        header.append(title, headerActions);
        root.append(header);

        this.toolbar = document.createElement('div');
        this.toolbar.className = 'mcore-p3d-toolbar';
        this.toolbar.setAttribute('role', 'toolbar');
        root.append(this.toolbar);

        this.note = document.createElement('div');
        this.note.className = 'mcore-p3d-status';
        this.note.setAttribute('role', 'status');
        root.append(this.note);

        this.workspace = document.createElement('div');
        this.workspace.className = 'mcore-p3d-workspace';
        root.append(this.workspace);

        this.modelTree = new PoseModelTree(
            this.workspace,
            () => {
                Promise.resolve(this.core.addBody()).catch(error => {
                    this.core.setStatus(`Add body failed: ${error.message}`);
                });
            },
            () => {
                this.core.deleteBody();
            },
            () => {
                this.core.selectScene();
            },
        );

        this.viewHost = document.createElement('div');
        this.viewHost.className = 'mcore-p3d-view-host';
        this.workspace.append(this.viewHost);

        this.transformBar = document.createElement('div');
        this.transformBar.className = 'mcore-p3d-transform-bar';
        this.transformBar.setAttribute('role', 'toolbar');
        this.transformBar.setAttribute('aria-label', 'Transform tools');
        this.transformBar.setAttribute('aria-orientation', 'vertical');
        this.viewHost.append(this.transformBar);

        this.footer = document.createElement('div');
        this.footer.className = 'mcore-p3d-footer';
        this.info = document.createElement('div');
        this.info.className = 'mcore-p3d-info';
        this.info.textContent = DEFAULT_INFO;
        this.footer.append(this.info);
        root.append(this.footer);

        document.body.appendChild(root);

        root.addEventListener('pointerdown', () => this.bringToFront(), { signal: this.abort.signal });
        for (const name of ['pointerdown', 'wheel']) {
            root.addEventListener(name, event => event.stopPropagation(), { signal: this.abort.signal });
        }
        root.addEventListener('keydown', event => this.onWindowKeyDown(event), { signal: this.abort.signal });
        root.addEventListener('input', event => event.stopPropagation(), { signal: this.abort.signal });

        // Drag the window by its header; CSS `resize: both` handles the corner.
        let drag = null;
        header.addEventListener('pointerdown', event => {
            if (event.button !== 0 || event.target.closest('button')) return;
            this.bringToFront();
            const rect = root.getBoundingClientRect();
            drag = { id: event.pointerId, offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top };
            try {
                header.setPointerCapture(event.pointerId);
            } catch {
                // ignore
            }
            event.preventDefault();
            event.stopPropagation();
        }, { signal: this.abort.signal });
        header.addEventListener('pointermove', event => {
            if (!drag || event.pointerId !== drag.id) return;
            const vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
            const rect = root.getBoundingClientRect();
            let left = event.clientX - drag.offsetX;
            let top = event.clientY - drag.offsetY;
            left = Math.min(Math.max(left, -rect.width + 120), vw - 120);
            top = Math.min(Math.max(top, 0), vh - 40);
            root.style.left = `${Math.round(left)}px`;
            root.style.top = `${Math.round(top)}px`;
            event.preventDefault();
            event.stopPropagation();
        }, { signal: this.abort.signal });
        const endDrag = event => {
            if (!drag || event.pointerId !== drag.id) return;
            drag = null;
            try {
                header.releasePointerCapture(event.pointerId);
            } catch {
                // ignore
            }
        };
        header.addEventListener('pointerup', endDrag, { signal: this.abort.signal });
        header.addEventListener('pointercancel', endDrag, { signal: this.abort.signal });
        window.addEventListener('resize', () => {
            const vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
            const rect = root.getBoundingClientRect();
            if (!rect.width) return;
            if (rect.left > vw - 100) root.style.left = `${Math.max(0, vw - rect.width)}px`;
            if (rect.top > vh - 40) root.style.top = `${Math.max(0, vh - 40)}px`;
        }, { signal: this.abort.signal });
    }

    buildToolbar() {
        const addButton = (text, action) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = text;
            button.addEventListener('click', action, { signal: this.abort.signal });
            this.toolbar.append(button);
            return button;
        };
        this.resetPoseButton = addButton('Reset pose', () => this.resetPose());
        this.resetViewButton = addButton('Reset view', () => this.core.resetView());
        this.undoButton = this.iconButton('undo', 'Undo', () => this.core.undo(), this.toolbar);
        this.redoButton = this.iconButton('redo', 'Redo', () => this.core.redo(), this.toolbar);
        this.floorButton = addButton('Floor: On', () => {
            this.core.setFloorVisible(!this.core.grid.visible);
            this.core.commit();
            this.core.record();
        });
        this.floorButton.title = 'Show or hide the white floor grid in the preview only';
        this.outlineButton = addButton('Outline: Off', () => {
            this.core.setOutlineVisible(!this.core.outlineEnabled);
            this.core.commit();
            this.core.record();
        });
        this.outlineButton.title = '4-pixel contrasting body outlines in the preview and images only (output pixels).';
        this.outlineButton.setAttribute('aria-pressed', 'false');
        this.saveCameraButton = this.iconButton('cameraSave', 'Save camera view', () => this.core.saveCameraView(), this.toolbar);
        this.saveCameraButton.title = 'Save current camera position, look-at target and FOV (overwrite saved view)';
        this.loadCameraButton = this.iconButton('cameraLoad', 'Load camera view', () => this.core.loadCameraView(), this.toolbar);
        this.loadCameraButton.title = 'Return to saved camera position, look-at target and FOV';

        const fovLabel = document.createElement('label');
        fovLabel.className = 'mcore-p3d-fov';
        fovLabel.textContent = 'FOV';
        fovLabel.title = 'Vertical camera field of view in degrees (preview and all outputs)';
        this.fovSlider = document.createElement('input');
        this.fovSlider.type = 'range';
        this.fovSlider.min = String(MIN_FOV);
        this.fovSlider.max = String(MAX_FOV);
        this.fovSlider.step = '1';
        this.fovSlider.value = String(DEFAULT_FOV);
        this.fovSlider.setAttribute('aria-label', 'Camera FOV slider');
        this.fovInput = document.createElement('input');
        this.fovInput.type = 'number';
        this.fovInput.min = String(MIN_FOV);
        this.fovInput.max = String(MAX_FOV);
        this.fovInput.step = '1';
        this.fovInput.value = String(DEFAULT_FOV);
        this.fovInput.setAttribute('aria-label', 'Camera FOV in degrees');
        fovLabel.append(this.fovSlider, this.fovInput, document.createTextNode('°'));
        this.toolbar.append(fovLabel);
        for (const input of [this.fovSlider, this.fovInput]) {
            const signal = this.abort.signal;
            input.addEventListener('pointerdown', () => this.core.record(), { signal });
            input.addEventListener('focus', () => this.core.record(), { signal });
            input.addEventListener('input', () => {
                if (input.value !== '' && validFov(Number(input.value))) this.core.setFov(Number(input.value), false);
            }, { signal });
            input.addEventListener('change', () => {
                if (input.value === '') this.syncFovInputs();
                else this.core.setFov(Number(input.value), false);
                this.core.record();
            }, { signal });
        }

        this.actionsContainer = document.createElement('div');
        this.actionsContainer.className = 'mcore-p3d-actions';
        this.toolbar.append(this.actionsContainer);
        for (const action of this.facade.actions) this.addActionButton(action);
    }

    iconButton(icon, label, action, parent = this.toolbar) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mcore-p3d-icon-button';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.style.cssText = 'display:flex;align-items:center;justify-content:center;width:28px;height:28px;flex:0 0 auto;padding:4px;background:#333;color:#ddd;border:1px solid #606060;border-radius:4px;cursor:pointer';
        button.addEventListener('click', action, { signal: this.abort.signal });
        const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '20');
        svg.setAttribute('height', '20');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.8');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        svg.style.pointerEvents = 'none';
        for (const d of TOOL_ICONS[icon]) {
            const path = document.createElementNS(ns, 'path');
            path.setAttribute('d', d);
            svg.append(path);
        }
        button.append(svg);
        parent.append(button);
        return button;
    }

    addActionButton(action) {
        if (this.actionButtons.has(action)) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = action.label;
        if (action.title) button.title = action.title;
        if (action.fontWeight) button.style.fontWeight = action.fontWeight;
        button.addEventListener('click', () => {
            if (button.disabled) return;
            action.onClick();
        }, { signal: this.abort.signal });
        this.actionsContainer.append(button);
        this.actionButtons.set(action, button);
        this.refreshActionButton(action, button);
    }

    refreshActionButton(action, button) {
        const enabled = !!action.isEnabled?.();
        button.disabled = !enabled;
        button.style.opacity = enabled ? '1' : '.45';
        button.style.cursor = enabled ? 'pointer' : 'default';
    }

    refreshActions() {
        for (const [action, button] of this.actionButtons) this.refreshActionButton(action, button);
    }

    buildViewport() {
        this.viewport = new Pose3DViewport({ host: this.viewHost, core: this.core, mode: 'editor', preserveDrawingBuffer: false });
        this.orbit = this.viewport.orbit;
        const canvas = this.canvas = this.viewport.renderer.domElement;
        canvas.tabIndex = 0;

        this.gizmo = new TransformControls(this.core.camera, canvas);
        this.gizmo.setSize(.7);
        this.gizmo.setSpace('local');
        this.gizmoHelper = this.gizmo.getHelper();
        this.core.scene.add(this.gizmoHelper);
        this.core.editorHelpers.add(this.gizmoHelper);
        this.gizmo.addEventListener('change', () => this.updateTransformTools());
        this.gizmo.addEventListener('dragging-changed', event => {
            this.orbit.enabled = !event.value;
            if (!event.value) {
                this.core.commit();
                this.core.record();
            }
        });
        this.gizmo.addEventListener('objectChange', () => {
            this.core.applyGizmoTransform(this.gizmo.object, this.gizmo.mode);
        });

        for (const [mode, label, shortcut] of [['rotate', 'Rotate', 'E'], ['translate', 'Move', 'W'], ['scale', 'Scale', 'R']]) {
            const button = this.iconButton(mode, label, () => {
                this.setMode(mode);
                canvas.focus({ preventScroll: true });
            }, this.transformBar);
            button.title = `${label} (${shortcut})`;
            button.style.width = button.style.height = '34px';
            button.setAttribute('aria-pressed', 'false');
            button.disabled = true;
            this.transformTools.set(mode, button);
        }
        this.transformTools.get('scale').title = 'Scale (R): root / selected bone. Hand/foot targets scale the end bone; poles only move.';
        for (const event of ['pointerdown', 'pointerup', 'pointermove', 'wheel']) {
            this.transformBar.addEventListener(event, e => e.stopPropagation(), { signal: this.abort.signal });
        }

        this.lightControl = new PoseLightControl(
            this.viewHost,
            this.core.camera,
            () => this.core.keyLight.position.clone().sub(this.core.keyLight.target.position).normalize(),
            direction => {
                this.core.setLightDirection(direction);
                this.core.commit();
            },
            () => this.core.record(),
        );

        this.bindCanvasInteractions(canvas);
    }

    bindCanvasInteractions(canvas) {
        const core = this.core;
        const signal = this.abort.signal;
        let start = null, suppressedGizmo = null, middlePan = null;
        const restoreGizmo = () => {
            if (suppressedGizmo !== null) {
                this.gizmo.enabled = suppressedGizmo;
                this.gizmo.axis = null;
                suppressedGizmo = null;
            }
        };
        // Capture before TransformControls' bubbling listener. A different IK
        // handle must be selectable even under the previous control's picker.
        canvas.addEventListener('pointerdown', event => {
            if (event.button !== 0 || this.gizmo.dragging) return;
            const object = core.pickObjectAt(event.clientX, event.clientY, canvas);
            if (object?.userData.chain && object !== core.selected) {
                suppressedGizmo = this.gizmo.enabled;
                this.gizmo.enabled = false;
                this.gizmo.axis = null;
            }
        }, { capture: true, signal });
        canvas.addEventListener('pointerdown', event => {
            start = event.button === 0 ? [event.clientX, event.clientY, this.gizmo.dragging] : null;
            if (event.button === 1) {
                middlePan = [event.clientX, event.clientY];
                try {
                    canvas.setPointerCapture(event.pointerId);
                } catch {
                    // ignore
                }
                event.preventDefault();
                event.stopImmediatePropagation();
            }
            if (event.button === 0) canvas.focus({ preventScroll: true });
        }, { signal });
        canvas.addEventListener('pointermove', event => {
            if (!middlePan || (event.buttons & 4) === 0) return;
            const dx = event.clientX - middlePan[0], dy = event.clientY - middlePan[1];
            middlePan = [event.clientX, event.clientY];
            const distance = core.camera.position.distanceTo(core.cameraTarget);
            const scale = 2 * distance * Math.tan(T.MathUtils.degToRad(core.camera.fov * .5)) / (canvas.clientHeight || 1);
            const right = new T.Vector3().setFromMatrixColumn(core.camera.matrixWorld, 0);
            const up = new T.Vector3().setFromMatrixColumn(core.camera.matrixWorld, 1);
            const delta = right.multiplyScalar(-dx * scale).add(up.multiplyScalar(dy * scale));
            core.camera.position.add(delta);
            core.cameraTarget.add(delta);
            this.orbit.update();
            core.markCameraDirty();
            core.emit('camera');
            core.emit('render');
            event.preventDefault();
            event.stopImmediatePropagation();
        }, { signal });
        canvas.addEventListener('pointerup', event => {
            if (event.button === 1) {
                middlePan = null;
                core.flushCameraCommit();
                event.preventDefault();
                event.stopImmediatePropagation();
            }
        }, { signal });
        canvas.addEventListener('pointerup', event => {
            if (event.button !== 0) return;
            restoreGizmo();
            const pressed = start;
            start = null;
            if (!pressed || pressed[2] || Math.hypot(event.clientX - pressed[0], event.clientY - pressed[1]) > 4 || this.gizmo.axis) return;
            const object = core.pickObjectAt(event.clientX, event.clientY, canvas);
            if (object) {
                core.selectObject(object);
                core.commit();
            }
        }, { signal });
        canvas.addEventListener('pointercancel', () => {
            restoreGizmo();
            start = null;
            middlePan = null;
        }, { signal });
    }

    bindCoreEvents() {
        const on = (event, handler) => this.coreUnsubscribes.push(this.core.on(event, handler));
        on('status', text => {
            if (this.closed) return;
            this.note.textContent = text ?? '';
        });
        on('loading', () => this.syncUiState());
        on('ui', () => {
            this.syncUiState();
            this.refreshActions();
        });
        on('selection', () => {
            if (this.closed) return;
            this.resetGizmoForSelection();
            this.syncTreeSelection();
            this.updateTransformTools();
            this.updateInfo();
            this.syncUiState();
        });
        on('structure', () => {
            if (this.closed) return;
            this.rebuildTree();
            this.ensureGizmoAttached();
            this.updateTransformTools();
            this.updateInfo();
            this.syncUiState();
        });
        on('settings', () => {
            if (this.closed) return;
            this.syncSettingsControls();
        });
        on('history', () => {
            if (this.closed) return;
            this.syncHistoryControls();
        });
        on('camera', () => {
            if (this.closed) return;
            this.lightControl?.draw();
        });
        on('render', () => {
            if (this.closed) return;
            this.viewport?.invalidate();
            this.lightControl?.draw();
        });
        on('transform', () => {
            if (this.closed) return;
            this.syncRootSizes();
            this.updateTransformTools();
        });
    }

    syncAll() {
        this.note.textContent = this.core.status ?? '';
        this.rebuildTree();
        this.ensureGizmoAttached();
        this.updateInfo();
        this.syncUiState();
        this.refreshActions();
    }

    syncUiState() {
        if (this.closed) return;
        const loading = this.core.loading || this.core.disposed;
        this.resetPoseButton.disabled = loading;
        this.resetViewButton.disabled = loading;
        this.modelTree?.setActions(loading, !!this.core.selectedBody);
        this.syncHistoryControls();
        this.syncSettingsControls();
        this.updateTransformTools();
        this.refreshActions();
    }

    syncHistoryControls() {
        const loading = this.core.loading || this.core.disposed;
        this.undoButton.disabled = loading || !(this.core.history?.length > 1);
        this.redoButton.disabled = loading || !(this.core.future?.length > 0);
    }

    syncFovInputs() {
        const value = String(this.core.camera.fov);
        this.fovSlider.value = value;
        this.fovInput.value = value;
    }

    syncSettingsControls() {
        const core = this.core;
        const floorVisible = core.grid.visible;
        this.floorButton.textContent = floorVisible ? 'Floor: On' : 'Floor: Off';
        this.floorButton.setAttribute('aria-pressed', String(floorVisible));
        this.floorButton.style.backgroundColor = floorVisible ? '#36536b' : '';
        this.outlineButton.textContent = core.outlineEnabled ? 'Outline: On' : 'Outline: Off';
        this.outlineButton.setAttribute('aria-pressed', String(core.outlineEnabled));
        this.outlineButton.style.backgroundColor = core.outlineEnabled ? '#36536b' : '';
        this.syncFovInputs();
        const loading = core.loading || core.disposed;
        for (const button of [this.floorButton, this.outlineButton, this.saveCameraButton, this.loadCameraButton]) {
            button.disabled = loading;
        }
        this.loadCameraButton.disabled = loading || !validCameraView(core.savedCamera);
        for (const input of [this.fovSlider, this.fovInput]) input.disabled = loading;
    }

    rebuildTree() {
        for (const panel of this.panels.values()) panel.dispose();
        this.panels.clear();
        for (const child of [...this.modelTree.branch.children]) child.remove();
        for (const body of this.core.bodies) {
            const panel = new PoseShapePanel(this.modelTree, body, this.core, {
                onSelect: () => {
                    this.core.activateBody(body);
                    this.core.selectObject(body.rootControl);
                    this.core.commit();
                },
            });
            this.panels.set(body, panel);
        }
        if (this.core.bodies.length && this.modelTree.branch.hidden) this.modelTree.expand.click();
        this.syncTreeSelection();
        this.syncRootSizes();
    }

    syncRootSizes() {
        for (const panel of this.panels.values()) panel.syncRootSize();
    }

    syncTreeSelection() {
        const sceneSelected = this.core.selectedBody === null;
        this.modelTree.sceneButton.setAttribute('aria-selected', String(sceneSelected));
        this.modelTree.sceneButton.style.backgroundColor = sceneSelected ? '#36536b' : '#333';
        this.modelTree.sceneButton.style.borderColor = sceneSelected ? '#83a9c9' : '#606060';
        for (const [body, panel] of this.panels) panel.select(body === this.core.selectedBody);
    }

    resetGizmoForSelection() {
        const object = this.core.selected;
        if (!object) {
            this.gizmo.detach();
            this.updateTransformTools();
            return;
        }
        this.gizmo.attach(object);
        if (object.userData.rootController || object.userData.chain || object === this.core.pelvisBone) {
            this.gizmo.setMode('translate');
            this.gizmo.setSpace('world');
        } else {
            this.gizmo.setMode('rotate');
            this.gizmo.setSpace('local');
        }
        this.updateTransformTools();
    }

    ensureGizmoAttached() {
        const object = this.core.selected;
        if (!object) {
            if (this.gizmo.object) this.gizmo.detach();
            this.updateTransformTools();
            return;
        }
        if (this.gizmo.object !== object) {
            this.gizmo.attach(object);
            if (object.userData.rootController || object.userData.chain || object === this.core.pelvisBone) {
                this.gizmo.setMode('translate');
                this.gizmo.setSpace('world');
            } else {
                this.gizmo.setMode('rotate');
                this.gizmo.setSpace('local');
            }
        }
        this.updateTransformTools();
    }

    updateTransformTools() {
        const core = this.core;
        const object = core.selected;
        const chain = object?.userData.chain;
        const pole = chain && object.userData.kind === 'pole';
        const root = object?.userData.rootController;
        const pelvis = object === core.pelvisBone;
        for (const [mode, button] of this.transformTools) {
            const allowed = mode === 'translate' ? root || chain || pelvis : mode === 'rotate' ? !pole && !pelvis : !pole;
            button.disabled = core.loading || core.disposed || !object || !allowed;
            const active = !button.disabled && this.gizmo.mode === mode;
            button.setAttribute('aria-pressed', String(active));
            button.style.backgroundColor = active ? '#36536b' : '#333';
            button.style.borderColor = active ? '#83a9c9' : '#606060';
            button.style.opacity = button.disabled ? '.45' : '1';
            button.style.cursor = button.disabled ? 'default' : 'pointer';
        }
    }

    updateInfo() {
        const object = this.core.selected;
        this.info.textContent = object
            ? `${object.name} · White: rotate / scale · Green/Purple: move · W move / E rotate / R scale (no pole scale)`
            : DEFAULT_INFO;
    }

    setMode(mode) {
        const selected = this.core.selected;
        if (!selected || !['translate', 'rotate', 'scale'].includes(mode)) return;
        const chain = selected.userData.chain;
        const body = selected.userData.poseBody;
        const bones = body?.bones ?? this.core.bones;
        if (chain) {
            if (selected.userData.kind === 'pole') mode = 'translate';
            if (mode === 'rotate' || mode === 'scale') {
                this.gizmo.attach(bones[chain.ids[2]]);
                this.gizmo.setSpace('local');
            } else {
                this.gizmo.attach(selected);
                this.gizmo.setSpace('world');
            }
        } else if (selected.userData.rootController) {
            this.gizmo.attach(selected);
            this.gizmo.setSpace(mode === 'translate' ? 'world' : 'local');
        } else if (selected === this.core.pelvisBone) {
            if (mode !== 'scale') mode = 'translate';
            this.gizmo.attach(selected);
            this.gizmo.setSpace(mode === 'scale' ? 'local' : 'world');
        } else {
            if (mode !== 'scale') mode = 'rotate';
            this.gizmo.attach(selected);
            this.gizmo.setSpace('local');
        }
        this.gizmo.setMode(mode);
        this.updateTransformTools();
    }

    resetPose() {
        if (this.core.loading || this.core.disposed || !this.core.selectedBody) return;
        try {
            const result = this.core.reset();
            result?.catch?.(error => this.core.setStatus(`Reset pose failed: ${error.message}`));
        } catch (error) {
            this.core.setStatus(`Reset pose failed: ${error.message}`);
        }
    }

    onWindowKeyDown(event) {
        if (this.closed) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.close();
            return;
        }
        if (event.target === this.canvas && ownsWindowKey(event, this.root) && plainEditorKey(event)) {
            const mode = { w: 'translate', e: 'rotate', r: 'scale' }[event.key.toLowerCase()];
            if (mode) {
                event.preventDefault();
                event.stopPropagation();
                this.setMode(mode);
                return;
            }
        }
        event.stopPropagation();
    }

    bringToFront() {
        if (this.closed) return;
        this.root.style.zIndex = String(++windowZ);
    }

    focus() {
        if (this.closed) return;
        this.bringToFront();
        try {
            this.root.focus({ preventScroll: true });
        } catch {
            // ignore
        }
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        for (const unsubscribe of this.coreUnsubscribes.splice(0)) {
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
        for (const panel of this.panels.values()) panel.dispose();
        this.panels.clear();
        try {
            this.gizmo.detach();
        } catch {
            // ignore
        }
        try {
            if (this.gizmoHelper) {
                this.core.editorHelpers.delete(this.gizmoHelper);
                this.core.scene.remove(this.gizmoHelper);
            }
            this.gizmo.dispose();
        } catch {
            // ignore
        }
        try {
            this.lightControl?.dispose();
        } catch {
            // ignore
        }
        try {
            this.viewport?.dispose();
        } catch {
            // ignore
        }
        try {
            this.root?.remove();
        } catch {
            // ignore
        }
        if (this.facade.window === this) this.facade.window = null;
        const restore = this.restoreFocus;
        if (restore?.isConnected) {
            try {
                restore.focus({ preventScroll: true });
            } catch {
                // ignore
            }
        }
    }
}
