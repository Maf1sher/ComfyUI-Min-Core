// Dedicated large editor modal. All editing UI lives here; the node owns the
// output camera and renders the shared scene from it. The editor viewport uses
// its own transient navigation camera so orbiting here never moves that output camera.
import * as T from '../vendor/three/three.module.min.js';
import { TransformControls } from '../vendor/three/TransformControls.js';
import { PoseLightControl } from '../util/pose_light_control.js';
import { PoseModelTree, PoseShapePanel } from '../util/pose_shape_control.js';
import { PoseContactPanel } from '../util/pose_contact_controls.js';
import { Pose3DViewport } from './viewport.js';
import { plainEditorKey, ownsWindowKey } from '../util/editor_keyboard.js';
import { targetInfo, defaultModeFor, pickControlsAt, pickBodyBoneAt, pickContactAt, pickSurfaceHitAt } from '../core/pose_picking.js';

const TOOL_ICONS = {
    rotate: ['M21 10a9 9 0 1 0-2.7 6.4', 'M21 3v7h-7'],
    translate: ['M12 3v18M3 12h18', 'M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3'],
    scale: ['M15 3h6v6M21 3l-7 7', 'M9 21H3v-6M3 21l7-7'],
    undo: ['M3 7v6h6', 'M21 17a9 9 0 0 0-15.5-6.5L3 13'],
    redo: ['M21 7v6h-6', 'M3 17a9 9 0 0 1 15.5-6.5L21 13'],
};

let windowZ = 2000;
const DEFAULT_INFO = 'Click a joint / IK handle (drag IK handles to move) · W move · E rotate · R scale · M mirror · F frame selection';
const DEFAULT_CONTACT_INFO = 'Contact mode: click a marker or an entry in Contacts · A arms Attach on drop (preview, then release to attach) · C toggles mode · W move · E rotate · R scale · M mirror · F frame selection';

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
        this.preferredMode = null;
        this.infoOverride = '';
        this.attachArmed = false;
        this.pendingRepinContact = null;
        this.dragTransaction = null;
        this.pendingHandle = null;
        this.suppressedGizmo = null;
        this.hoverFrame = 0;
        this.hoverPoint = null;
        this.hoverCandidates = [];
        this.lastClick = null;
        this.dragRaycaster = new T.Raycaster();
        this.dragHit = new T.Vector3();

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
        root.setAttribute('aria-modal', 'true');
        root.setAttribute('aria-label', '3D Pose Editor Min');
        root.tabIndex = -1;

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
        close.title = 'Close window (Esc)';
        close.setAttribute('aria-label', 'Close window');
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
        this.contactPanel = new PoseContactPanel(this.modelTree.root, this.core, {
            onRepin: contact => this.startRepin(contact),
        });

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

        this.backdrop = document.createElement('div');
        this.backdrop.className = 'mcore-p3d-backdrop';
        this.backdrop.setAttribute('aria-hidden', 'true');
        document.body.appendChild(this.backdrop);
        document.body.appendChild(root);

        // The modal and its backdrop own all pointer/wheel input so the
        // ComfyUI workflow behind the editor cannot be panned, zoomed or edited.
        const blockedEvents = [
            'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
            'mousedown', 'mousemove', 'mouseup', 'click', 'dblclick',
            'contextmenu', 'wheel', 'touchstart', 'touchmove', 'touchend',
        ];
        for (const name of blockedEvents) {
            this.backdrop.addEventListener(name, event => event.stopPropagation(), { signal: this.abort.signal });
            root.addEventListener(name, event => event.stopPropagation(), { signal: this.abort.signal });
        }
        root.addEventListener('pointerdown', () => this.bringToFront(), { signal: this.abort.signal });
        this.backdrop.addEventListener('click', event => {
            if (event.target === this.backdrop) this.close();
        }, { signal: this.abort.signal });
        root.addEventListener('keydown', event => this.onWindowKeyDown(event), { signal: this.abort.signal });
        root.addEventListener('input', event => event.stopPropagation(), { signal: this.abort.signal });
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
        this.undoButton = this.iconButton('undo', 'Undo (Ctrl+Z)', () => this.core.undo(), this.toolbar);
        this.redoButton = this.iconButton('redo', 'Redo (Ctrl+Shift+Z / Ctrl+Y)', () => this.core.redo(), this.toolbar);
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
        this.pointGroupButtons = new Map();
        for (const [group, label, title] of [
            ['fingers', 'Fingers', 'Show or hide finger joint points for the selected body (wrist and IK handles stay available).'],
            ['toes', 'Toes', 'Show or hide foot-ball / toe points for the selected body (leg IK targets stay available).'],
            ['jaw', 'Jaw', 'Show or hide the jaw point (mouth opening) for the selected body.'],
        ]) {
            const button = addButton(`${label}: On`, () => {
                this.core.setControlGroupVisible(group, !this.core.controlVisibility[group]);
            });
            button.title = title;
            button.setAttribute('aria-pressed', 'true');
            this.pointGroupButtons.set(group, { button, label });
        }
        this.mirrorButton = addButton('Mirror X: Off', () => {
            const body = this.core.selectedBody;
            if (body) this.core.setBodyMirror(body, !body.mirrorX);
        });
        this.mirrorButton.title = 'Mirror paired edits (arms, legs, hands, fingers and IK handles) across the active body\'s torso/pelvis sagittal plane (M).';
        this.mirrorButton.setAttribute('aria-pressed', 'false');
        this.contactButton = addButton('Contact mode: Off', () => {
            this.core.setContactMode(!this.core.contactMode);
        });
        this.contactButton.title = 'Show IK targets for all bodies, contact markers and the Contacts panel (C).';
        this.contactButton.setAttribute('aria-pressed', 'false');
        this.attachButton = addButton('Attach on drop: Off', () => this.toggleAttachArmed());
        this.attachButton.title = 'When armed, releasing a hand/foot IK target over another body creates a contact at the previewed point (A). Off by default so regular dragging never creates contacts.';
        this.attachButton.setAttribute('aria-pressed', 'false');
        this.pauseContactButton = addButton('Pause contact', () => {
            const contact = this.core.selectedContact;
            if (contact) this.core.setContactEnabled(contact, contact.enabled === false);
        });
        this.pauseContactButton.title = 'Pause or resume the selected contact so the limb can be posed freely or snapped back to its anchor (P).';
        this.pauseContactButton.setAttribute('aria-pressed', 'false');
        this.repinContactButton = addButton('Re-pin contact', () => {
            if (this.pendingRepinContact) this.cancelRepin();
            else if (this.core.selectedContact) this.startRepin(this.core.selectedContact);
        });
        this.repinContactButton.title = 'Move the selected contact anchor by clicking a new point on the other body\'s surface.';
        this.repinContactButton.setAttribute('aria-pressed', 'false');
        this.removeContactButton = addButton('Remove contact', () => {
            const contact = this.core.selectedContact;
            if (contact) this.core.deleteContact(contact);
        });
        this.removeContactButton.title = 'Remove the selected contact (Delete/Backspace).';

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
        this.viewport = new Pose3DViewport({
            host: this.viewHost,
            core: this.core,
            mode: 'editor',
            preserveDrawingBuffer: false,
            onViewChange: () => this.lightControl?.draw(),
        });
        this.orbit = this.viewport.orbit;
        const canvas = this.canvas = this.viewport.renderer.domElement;
        const camera = this.viewport.camera;
        canvas.tabIndex = 0;

        this.gizmo = new TransformControls(camera, canvas);
        this.gizmo.setSize(.85);
        this.gizmo.setSpace('local');
        this.gizmoHelper = this.gizmo.getHelper();
        this.core.scene.add(this.gizmoHelper);
        this.core.editorHelpers.add(this.gizmoHelper);
        this.tooltip = document.createElement('div');
        this.tooltip.className = 'mcore-p3d-tooltip';
        this.tooltip.hidden = true;
        this.viewHost.append(this.tooltip);
        this.gizmo.addEventListener('change', () => this.updateTransformTools());
        this.gizmo.addEventListener('dragging-changed', event => {
            this.orbit.enabled = !event.value;
            if (event.value) {
                this.beginDrag('gizmo', this.gizmo.object);
            } else {
                this.finishDrag(this.dragTransaction);
            }
        });
        this.gizmo.addEventListener('objectChange', () => {
            if (this.dragTransaction?.cancelled) return;
            this.core.applyGizmoTransform(this.gizmo.object, this.gizmo.mode, { commit: false });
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
        this.transformTools.get('scale').title = 'Scale (R): root, pelvis or selected bone. Paired bones are not scale-mirrored.';
        for (const event of ['pointerdown', 'pointerup', 'pointermove', 'wheel']) {
            this.transformBar.addEventListener(event, e => e.stopPropagation(), { signal: this.abort.signal });
        }

        this.lightControl = new PoseLightControl(
            this.viewHost,
            camera,
            () => this.core.keyLight.position.clone().sub(this.core.keyLight.target.position).normalize(),
            direction => {
                this.core.setLightDirection(direction);
                this.core.commit();
            },
            () => this.core.record(),
        );

        this.bindCanvasInteractions(canvas);
    }

    pointerNdc(event, canvas) {
        const rect = canvas.getBoundingClientRect();
        return {
            x: 2 * (event.clientX - rect.left) / rect.width - 1,
            y: 1 - 2 * (event.clientY - rect.top) / rect.height,
        };
    }

    beginDrag(kind, object, extra = {}) {
        if (!object) return null;
        const body = object.userData?.poseBody ?? this.core.selectedBody;
        this.tooltip.hidden = true;
        this.infoOverride = '';
        this.dragTransaction = {
            kind,
            object,
            body,
            state: this.core.captureDragState(object),
            cancelled: false,
            ...extra,
        };
        return this.dragTransaction;
    }

    finishDrag(transaction = this.dragTransaction, event = null) {
        if (!transaction || this.dragTransaction !== transaction) return;
        this.dragTransaction = null;
        if (transaction.cancelled) {
            // TransformControls mutates its attached object before emitting
            // objectChange. Once cancelled, those live mutations are ignored,
            // so re-apply the pre-drag snapshot before the final commit.
            this.core.clearContactPreview();
            this.core.restoreDragState(transaction.state);
        } else if (transaction.kind === 'contact' && event) {
            this.updateContactDrag(transaction, event, true);
            this.core.clearContactPreview();
        } else if (transaction.kind === 'handle' && event) {
            if (!this.tryCreateContactFromDrop(transaction, event)) this.core.clearContactPreview();
        } else {
            this.core.clearContactPreview();
        }
        this.core.commit();
        if (!transaction.cancelled) this.core.record();
        if (!transaction.cancelled && (transaction.kind === 'contact' || transaction.kind === 'handle')) this.core.emit('contacts');
        this.orbit.enabled = !this.gizmo.dragging && !this.pendingHandle;
        if (transaction.kind === 'contact' || transaction.kind === 'handle') this.attachGizmoForSelection();
        this.infoOverride = '';
        this.updateTransformTools();
        this.updateInfo();
        this.contactPanel?.refresh();
    }

    cancelActiveDrag() {
        const transaction = this.dragTransaction;
        if (!transaction || transaction.cancelled) return false;
        transaction.cancelled = true;
        this.core.clearContactPreview();
        this.core.restoreDragState(transaction.state);
        this.core.commit();
        if (transaction.kind === 'contact' || transaction.kind === 'handle') this.attachGizmoForSelection();
        this.infoOverride = '';
        this.updateTransformTools();
        this.updateInfo();
        this.contactPanel?.refresh();
        return true;
    }

    restorePendingHandle() {
        const pending = this.pendingHandle;
        this.pendingHandle = null;
        if (pending) {
            try {
                if (this.canvas?.hasPointerCapture(pending.pointerId)) this.canvas.releasePointerCapture(pending.pointerId);
            } catch {
                // ignore
            }
        }
        if (this.suppressedGizmo !== null) {
            this.gizmo.enabled = this.suppressedGizmo;
            this.gizmo.axis = null;
            this.suppressedGizmo = null;
        }
        if (!this.gizmo.dragging) this.orbit.enabled = true;
        if (this.canvas) this.canvas.style.cursor = '';
    }

    startHandleDrag(pending, event) {
        if (!pending || pending.transaction) return;
        const canvas = this.canvas;
        const camera = this.viewport.camera;
        const handle = pending.handle;
        if (this.core.selected !== handle) this.core.selectObject(handle);
        this.lastClick = null;
        const body = handle.userData?.poseBody ?? this.core.selectedBody;
        const chain = handle.userData?.chain;
        const anchored = handle.userData?.kind === 'target' ? this.core.contactForChain(body, chain) : null;
        if (anchored && anchored.enabled !== false && !event.altKey) {
            const transaction = this.beginDrag('contact', handle, { handle, contact: anchored, lastProbe: 0, freeMove: false });
            pending.transaction = transaction;
            canvas.style.cursor = 'grabbing';
            this.infoOverride = 'Drag on the other body to slide · drag off its surface to pause and pose freely';
            this.updateInfo();
            return;
        }
        handle.parent?.updateWorldMatrix?.(true, false);
        const world = handle.getWorldPosition(new T.Vector3());
        const normal = camera.getWorldDirection(new T.Vector3());
        const plane = new T.Plane().setFromNormalAndCoplanarPoint(normal, world);
        this.dragRaycaster.setFromCamera(this.pointerNdc(event, canvas), camera);
        const hit = new T.Vector3();
        if (!this.dragRaycaster.ray.intersectPlane(plane, hit)) return;
        const transaction = this.beginDrag('handle', handle, {
            handle,
            plane,
            startHit: hit.clone(),
            startWorld: world.clone(),
        });
        if (anchored && anchored.enabled !== false && event.altKey) {
            transaction.skipContactDrop = true;
            this.core.removeContact(anchored, { record: false, commit: false, emit: false });
            this.infoOverride = 'Contact removed · drag to move the limb freely · Esc cancels';
            this.updateInfo();
        }
        pending.transaction = transaction;
        canvas.style.cursor = 'grabbing';
    }

    updateHandleDrag(pending, event) {
        const transaction = pending.transaction;
        if (!transaction || transaction.cancelled) return;
        if (transaction.kind === 'contact') {
            this.updateContactDrag(transaction, event, false);
            return;
        }
        this.updateHandleDragPlane(transaction, event);
        this.probeAttachPreview(transaction, event, false);
    }

    updateHandleDragPlane(transaction, event) {
        if (!transaction?.plane || !transaction.handle || !event) return;
        this.dragRaycaster.setFromCamera(this.pointerNdc(event, this.canvas), this.viewport.camera);
        if (!this.dragRaycaster.ray.intersectPlane(transaction.plane, this.dragHit)) return;
        const targetWorld = this.dragHit.clone().sub(transaction.startHit).add(transaction.startWorld);
        transaction.handle.parent.updateWorldMatrix(true, false);
        const local = transaction.handle.parent.worldToLocal(targetWorld);
        if (event.shiftKey) {
            const step = .02;
            local.set(Math.round(local.x / step) * step, Math.round(local.y / step) * step, Math.round(local.z / step) * step);
        }
        transaction.handle.position.copy(local);
        this.core.applyGizmoTransform(transaction.handle, 'translate', { commit: false });
    }

    probeContactDrag(transaction, event, force = false) {
        if (!transaction || transaction.cancelled || !transaction.contact || !event) return false;
        const now = performance.now();
        if (!force && now - (transaction.lastProbe ?? 0) < 40) return null;
        transaction.lastProbe = now;
        const anchorBody = this.core.findBody(transaction.contact.b?.body_id);
        if (!anchorBody?.bodyMesh) return false;
        const result = pickSurfaceHitAt(this.core, event.clientX, event.clientY, this.canvas, this.viewport.camera, { include: [anchorBody] });
        if (!result || result.body !== anchorBody) return false;
        return this.core.anchorContactFromHit(transaction.contact, anchorBody, result.hit, { rayOrigin: result.rayOrigin }) === true;
    }

    beginContactFreeMove(transaction, event) {
        if (!transaction?.contact || !event) return false;
        const contact = transaction.contact;
        if (contact.enabled !== false) {
            this.core.setContactEnabled(contact, false, { record: false, commit: false, emit: false });
        }
        transaction.freeMove = true;
        const handle = transaction.handle;
        if (!handle) return false;
        handle.parent?.updateWorldMatrix?.(true, false);
        const world = handle.getWorldPosition(new T.Vector3());
        const camera = this.viewport.camera;
        const plane = new T.Plane().setFromNormalAndCoplanarPoint(camera.getWorldDirection(new T.Vector3()), world);
        this.dragRaycaster.setFromCamera(this.pointerNdc(event, this.canvas), camera);
        const hit = new T.Vector3();
        if (!this.dragRaycaster.ray.intersectPlane(plane, hit)) return false;
        transaction.plane = plane;
        transaction.startHit = hit.clone();
        transaction.startWorld = world.clone();
        this.infoOverride = 'Contact paused · drag to pose freely · release to confirm';
        this.updateInfo();
        return true;
    }

    updateContactDrag(transaction, event, force = false) {
        if (!transaction || transaction.cancelled || !transaction.contact) return false;
        if (!transaction.freeMove) {
            const result = this.probeContactDrag(transaction, event, force);
            if (result === null) return false;
            if (result === true) return true;
            if (!this.beginContactFreeMove(transaction, event)) return false;
        }
        this.updateHandleDragPlane(transaction, event);
        return false;
    }

    buildAttachCandidate(transaction, event) {
        if (!this.core.contactMode || !this.attachArmed || !transaction || transaction.skipContactDrop || !event) return null;
        const handle = transaction.handle ?? transaction.object;
        const chain = handle?.userData?.chain;
        if (!chain || handle.userData?.kind !== 'target') return null;
        const body = handle.userData?.poseBody ?? this.core.selectedBody;
        if (!body || !this.core.bodies.includes(body) || this.core.contactForChain(body, chain)) return null;
        const result = pickSurfaceHitAt(this.core, event.clientX, event.clientY, this.canvas, this.viewport.camera, { exclude: [body] });
        if (!result) return null;
        const preview = this.core.previewContactFromHit(body, chain, result.body, result.hit, { rayOrigin: result.rayOrigin });
        if (!preview) return null;
        return { preview, result, body, chain };
    }

    probeAttachPreview(transaction, event, force = false) {
        if (transaction.kind !== 'handle' || transaction.skipContactDrop || !this.core.contactMode || !this.attachArmed) {
            if (this.core.contactPreview) this.core.clearContactPreview();
            return null;
        }
        const now = performance.now();
        if (!force && now - (transaction.lastPreview ?? 0) < 40) return transaction.previewHit ?? null;
        transaction.lastPreview = now;
        const next = this.buildAttachCandidate(transaction, event);
        transaction.previewHit = next;
        if (!next) {
            if (force || this.core.contactPreview) {
                this.core.clearContactPreview();
                if (!this.infoOverride || this.infoOverride.includes('attach') || this.infoOverride.includes('out of reach')) {
                    this.infoOverride = '';
                    this.updateInfo();
                }
            }
            return null;
        }
        this.infoOverride = next.preview.reached
            ? 'Release to attach contact'
            : 'Contact out of reach · move closer or Esc to cancel';
        this.updateInfo();
        return next;
    }

    tryCreateContactFromDrop(transaction, event) {
        if (!this.core.contactMode || !this.attachArmed || !transaction || transaction.skipContactDrop || !event) return false;
        const candidate = this.buildAttachCandidate(transaction, event);
        if (!candidate || !candidate.preview.reached) {
            this.core.clearContactPreview();
            return false;
        }
        const contact = this.core.addContactFromHit(candidate.body, candidate.chain, candidate.result.body, candidate.result.hit, {
            rayOrigin: candidate.result.rayOrigin,
        });
        this.core.clearContactPreview();
        return contact !== null;
    }

    clearHover() {
        this.hoverCandidates = [];
        this.core.setHoverObject(null);
        this.core.setHoveredContact(null);
        if (this.canvas) this.canvas.style.cursor = '';
        if (this.tooltip) this.tooltip.hidden = true;
    }

    showTooltip(text, x, y) {
        this.tooltip.textContent = text;
        this.tooltip.hidden = false;
        const rect = this.viewHost.getBoundingClientRect();
        const left = Math.max(6, Math.min(x - rect.left + 14, rect.width - this.tooltip.offsetWidth - 6));
        const top = Math.max(6, Math.min(y - rect.top + 14, rect.height - this.tooltip.offsetHeight - 6));
        this.tooltip.style.left = `${left}px`;
        this.tooltip.style.top = `${top}px`;
    }

    bodyDisplayName(body) {
        if (!body) return 'body';
        return body.label || `Human mesh ${String(body.id ?? '').replace(/^body-/, '')}`;
    }

    contactDescription(contact) {
        if (!contact) return 'contact';
        const bodyB = this.core.findBody(contact.b?.body_id);
        return `${contact.a?.chain ?? 'limb'} → ${this.bodyDisplayName(bodyB)}`;
    }

    toggleAttachArmed() {
        if (this.core.loading || this.core.disposed || !this.core.contactMode || this.core.bodies.length < 2) {
            this.infoOverride = !this.core.contactMode
                ? 'Turn on Contact mode (C) before arming Attach on drop.'
                : 'Attach on drop needs at least two bodies.';
            this.updateInfo();
            return false;
        }
        this.attachArmed = !this.attachArmed;
        if (!this.attachArmed) this.core.clearContactPreview();
        this.infoOverride = '';
        this.syncSettingsControls();
        this.updateInfo();
        return true;
    }

    startRepin(contact) {
        if (!contact || !this.core.contacts.includes(contact) || this.core.loading || this.core.disposed) return false;
        if (this.core.selectedContact !== contact) {
            this.core.selectContact(contact);
            this.core.commit();
        }
        this.pendingRepinContact = contact;
        this.core.clearContactPreview();
        this.infoOverride = `Re-pin ${this.contactDescription(contact)}: click the surface of the other body · Esc cancels`;
        this.updateInfo();
        this.syncSettingsControls();
        this.canvas?.focus?.({ preventScroll: true });
        return true;
    }

    cancelRepin() {
        if (!this.pendingRepinContact) return false;
        this.pendingRepinContact = null;
        this.infoOverride = '';
        this.updateInfo();
        this.syncSettingsControls();
        return true;
    }

    handleRepinPointer(event) {
        const contact = this.pendingRepinContact;
        if (!contact || !this.core.contacts.includes(contact)) {
            this.cancelRepin();
            return;
        }
        const anchorBody = this.core.findBody(contact.b?.body_id);
        if (!anchorBody?.bodyMesh) {
            this.cancelRepin();
            return;
        }
        const result = pickSurfaceHitAt(this.core, event.clientX, event.clientY, this.canvas, this.viewport.camera, { include: [anchorBody] });
        if (!result || result.body !== anchorBody) {
            this.infoOverride = `Re-pin ${this.contactDescription(contact)}: click the surface of the other body · Esc cancels`;
            this.updateInfo();
            return;
        }
        this.pendingRepinContact = null;
        this.core.repinContactFromHit(contact, anchorBody, result.hit, { rayOrigin: result.rayOrigin });
        this.infoOverride = '';
        this.updateInfo();
        this.syncSettingsControls();
    }

    updateHover(x, y) {
        if (this.closed || !this.canvas) return;
        if (this.gizmo.dragging || this.dragTransaction || this.pendingHandle) {
            this.clearHover();
            return;
        }
        const candidates = pickControlsAt(this.core, x, y, this.canvas, this.viewport.camera);
        this.hoverCandidates = candidates;
        const object = candidates[0]?.object ?? null;
        this.core.setHoverObject(object);
        if (!object) {
            const hit = pickContactAt(this.core, x, y, this.canvas, this.viewport.camera);
            const contact = hit?.contact ?? null;
            this.core.setHoveredContact(contact);
            this.canvas.style.cursor = contact ? 'pointer' : '';
            if (!contact) {
                this.tooltip.hidden = true;
                return;
            }
            const paused = contact.enabled === false || contact._paused;
            this.showTooltip(
                paused
                    ? `Contact: ${this.contactDescription(contact)} · paused — drag target to pose freely`
                    : `Contact: ${this.contactDescription(contact)} · drag target to slide · drag off surface to pause · Alt-drag to detach`,
                x, y,
            );
            return;
        }
        this.core.setHoveredContact(null);
        this.canvas.style.cursor = 'pointer';
        const info = targetInfo(this.core, object);
        const partner = this.core.mirrorPartner(object);
        const anchoredContact = info?.anchored
            ? this.core.contactForChain(object.userData?.poseBody ?? this.core.selectedBody, object.userData?.chain)
            : null;
        const text = info?.anchored
            ? `${info.label} · ${anchoredContact?.enabled === false ? 'contact paused (drag to pose freely)' : 'contact (drag to slide · drag off surface to pause · Alt-drag to detach)'}`
            : `${info?.label ?? 'Control'}${object.userData?.chain ? ' · drag to move' : ''}${partner ? ' · mirrored' : ''}`;
        this.showTooltip(text, x, y);
    }

    scheduleHover(clientX, clientY) {
        this.hoverPoint = [clientX, clientY];
        if (this.hoverFrame) return;
        this.hoverFrame = requestAnimationFrame(() => {
            this.hoverFrame = 0;
            if (this.closed || !this.hoverPoint) return;
            const [x, y] = this.hoverPoint;
            this.updateHover(x, y);
        });
    }

    selectAtPointer(clientX, clientY, cycle = false) {
        const candidates = pickControlsAt(this.core, clientX, clientY, this.canvas, this.viewport.camera);
        if (!candidates.length) {
            this.lastClick = null;
            const contactHit = pickContactAt(this.core, clientX, clientY, this.canvas, this.viewport.camera);
            if (contactHit?.contact) {
                if (this.core.selectedContact !== contactHit.contact) {
                    this.core.selectContact(contactHit.contact);
                    this.core.commit();
                }
                return;
            }
            const bone = pickBodyBoneAt(this.core, clientX, clientY, this.canvas, this.viewport.camera);
            if (bone) {
                this.core.selectObject(bone);
                this.core.commit();
            }
            return;
        }
        let index = 0;
        const now = performance.now();
        const previous = this.lastClick;
        const sameSet = previous && previous.candidates.length === candidates.length &&
            previous.candidates.every((object, i) => object === candidates[i].object);
        if (cycle && sameSet && now - previous.time < 700 &&
            Math.hypot(clientX - previous.x, clientY - previous.y) < 5) {
            index = (previous.index + 1) % candidates.length;
        }
        this.lastClick = { x: clientX, y: clientY, time: now, index, candidates: candidates.map(item => item.object) };
        const object = candidates[index].object;
        if (this.core.selected !== object) {
            this.core.selectObject(object);
            this.core.commit();
        }
    }

    bindCanvasInteractions(canvas) {
        const core = this.core;
        const signal = this.abort.signal;
        // TransformControls and OrbitControls raycast with the local editor
        // view camera; keep its aspect in sync with the editor viewport.
        for (const name of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) {
            canvas.addEventListener(name, () => this.viewport.applyViewAspect(), { capture: true, signal });
        }
        canvas.addEventListener('pointermove', event => {
            if (!this.gizmo.dragging) return;
            const snap = !!event.shiftKey;
            this.gizmo.setTranslationSnap(snap ? .02 : null);
            this.gizmo.setRotationSnap(snap ? T.MathUtils.degToRad(5) : null);
            this.gizmo.setScaleSnap(snap ? .05 : null);
        }, { capture: true, signal });

        let start = null, middlePan = null;
        // Capture before TransformControls' bubbling listener. Pressing an IK
        // target or pole selects it and arms a direct screen-plane drag; this
        // also lets a different handle be grabbed through the old gizmo.
        canvas.addEventListener('pointerdown', event => {
            if (event.button === 0 && this.pendingRepinContact) {
                this.handleRepinPointer(event);
                event.preventDefault();
                event.stopImmediatePropagation();
                canvas.focus({ preventScroll: true });
                return;
            }
            if (event.button !== 0 || this.gizmo.dragging || this.pendingHandle || this.dragTransaction) return;
            const candidates = pickControlsAt(core, event.clientX, event.clientY, canvas, this.viewport.camera);
            const previous = this.lastClick;
            const sameSet = previous && previous.candidates.length === candidates.length &&
                previous.candidates.every((object, i) => object === candidates[i].object);
            const repeat = candidates.length > 1 && sameSet && performance.now() - previous.time < 700 &&
                Math.hypot(event.clientX - previous.x, event.clientY - previous.y) < 5;
            // Visible pose controls take priority over gizmo rings passing
            // under them (a hip rotation ring can otherwise cover a hand IK
            // handle). Gizmo picking still owns presses with no control hit.
            if (!candidates.length) return;
            const candidate = candidates[0]?.object;
            if (!repeat && !candidate?.userData?.chain && !this.gizmo.axis) return;
            const index = repeat ? (previous.index + 1) % candidates.length : 0;
            const chosen = candidates[index].object;
            this.suppressedGizmo = this.gizmo.enabled;
            this.gizmo.enabled = false;
            this.gizmo.axis = null;
            this.orbit.enabled = false;
            this.pendingHandle = {
                pointerId: event.pointerId,
                handle: chosen,
                object: chosen,
                canDrag: !!chosen.userData?.chain,
                candidates: candidates.map(item => item.object),
                index,
                startX: event.clientX,
                startY: event.clientY,
                moved: false,
                transaction: null,
            };
            try {
                canvas.setPointerCapture(event.pointerId);
            } catch {
                // ignore
            }
            this.tooltip.hidden = true;
            canvas.focus({ preventScroll: true });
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
            if (this.pendingHandle && event.pointerId === this.pendingHandle.pointerId) {
                const pending = this.pendingHandle;
                if (!pending.transaction) {
                    if (Math.hypot(event.clientX - pending.startX, event.clientY - pending.startY) <= 4) return;
                    if (!pending.canDrag) {
                        pending.moved = true;
                        return;
                    }
                    this.startHandleDrag(pending, event);
                }
                if (pending.transaction) {
                    this.updateHandleDrag(pending, event);
                    event.preventDefault();
                    event.stopImmediatePropagation();
                }
                return;
            }
            if (middlePan && (event.buttons & 4) !== 0) {
                const dx = event.clientX - middlePan[0], dy = event.clientY - middlePan[1];
                middlePan = [event.clientX, event.clientY];
                const camera = this.viewport.camera, target = this.viewport.cameraTarget;
                const distance = camera.position.distanceTo(target);
                const scale = 2 * distance * Math.tan(T.MathUtils.degToRad(camera.fov * .5)) / (canvas.clientHeight || 1);
                const right = new T.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
                const up = new T.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
                const delta = right.multiplyScalar(-dx * scale).add(up.multiplyScalar(dy * scale));
                camera.position.add(delta);
                target.add(delta);
                this.orbit.update();
                camera.updateMatrixWorld(true);
                this.viewport.invalidate();
                this.lightControl?.draw();
                event.preventDefault();
                event.stopImmediatePropagation();
                return;
            }
            if (!event.buttons) this.scheduleHover(event.clientX, event.clientY);
        }, { signal });
        canvas.addEventListener('pointerup', event => {
            if (event.button === 1) {
                middlePan = null;
                event.preventDefault();
                event.stopImmediatePropagation();
            }
        }, { signal });
        canvas.addEventListener('pointerup', event => {
            if (!this.pendingHandle || event.pointerId !== this.pendingHandle.pointerId) return;
            const pending = this.pendingHandle;
            if (pending.transaction) {
                this.finishDrag(pending.transaction, event);
            } else if (!pending.moved) {
                if (core.selected !== pending.object) {
                    core.selectObject(pending.object);
                    core.commit();
                }
                this.lastClick = {
                    x: event.clientX,
                    y: event.clientY,
                    time: performance.now(),
                    index: pending.index,
                    candidates: pending.candidates,
                };
                this.scheduleHover(event.clientX, event.clientY);
            }
            this.restorePendingHandle();
            event.preventDefault();
            event.stopImmediatePropagation();
        }, { signal });
        canvas.addEventListener('pointerup', event => {
            if (event.button !== 0 || this.pendingHandle) return;
            const pressed = start;
            start = null;
            if (!pressed || pressed[2] || Math.hypot(event.clientX - pressed[0], event.clientY - pressed[1]) > 4 || this.gizmo.axis) return;
            this.selectAtPointer(event.clientX, event.clientY, true);
            this.scheduleHover(event.clientX, event.clientY);
        }, { signal });
        canvas.addEventListener('pointerleave', () => {
            if (this.pendingHandle || this.dragTransaction) return;
            this.hoverPoint = null;
            this.clearHover();
        }, { signal });
        canvas.addEventListener('pointercancel', () => {
            if (this.dragTransaction) this.cancelActiveDrag();
            if (this.pendingHandle) {
                if (this.pendingHandle.transaction) this.finishDrag(this.pendingHandle.transaction);
                this.restorePendingHandle();
            }
            start = null;
            middlePan = null;
            this.clearHover();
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
            if (this.pendingRepinContact && this.core.selectedContact !== this.pendingRepinContact) this.pendingRepinContact = null;
            this.infoOverride = '';
            this.attachGizmoForSelection();
            this.syncTreeSelection();
            this.updateTransformTools();
            this.updateInfo();
            this.syncUiState();
        });
        on('structure', () => {
            if (this.closed) return;
            if (this.core.bodies.length < 2) {
                this.attachArmed = false;
                this.pendingRepinContact = null;
                this.core.clearContactPreview();
            }
            this.rebuildTree();
            this.attachGizmoForSelection();
            this.updateTransformTools();
            this.updateInfo();
            this.syncUiState();
        });
        on('settings', () => {
            if (this.closed) return;
            if (!this.core.contactMode) {
                this.attachArmed = false;
                this.pendingRepinContact = null;
                this.core.clearContactPreview();
            }
            this.syncSettingsControls();
            this.attachGizmoForSelection();
            this.contactPanel?.refresh();
            this.updateInfo();
        });
        on('history', () => {
            if (this.closed) return;
            this.syncHistoryControls();
        });
        on('contacts', () => {
            if (this.closed) return;
            if (this.pendingRepinContact && !this.core.contacts.includes(this.pendingRepinContact)) this.pendingRepinContact = null;
            if (!this.pendingHandle && !this.dragTransaction) this.attachGizmoForSelection();
            this.syncSettingsControls();
            this.updateTransformTools();
            this.contactPanel?.refresh();
            this.updateInfo();
        });
        on('imported', payload => {
            if (this.closed) return;
            this.viewport?.fitToPositions(payload?.positions);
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
        this.attachGizmoForSelection();
        this.updateInfo();
        this.syncUiState();
        this.refreshActions();
    }

    syncUiState() {
        if (this.closed) return;
        const loading = this.core.loading || this.core.disposed;
        this.resetPoseButton.disabled = loading;
        this.modelTree?.setActions(loading, !!this.core.selectedBody);
        this.syncHistoryControls();
        this.syncSettingsControls();
        this.contactPanel?.refresh();
        this.updateTransformTools();
        this.refreshActions();
    }

    syncHistoryControls() {
        const loading = this.core.loading || this.core.disposed;
        this.undoButton.disabled = loading || !(this.core.history?.length > 1);
        this.redoButton.disabled = loading || !(this.core.future?.length > 0);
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
        for (const [group, { button, label }] of this.pointGroupButtons) {
            const shown = core.controlVisibility[group] !== false;
            button.textContent = `${label}: ${shown ? 'On' : 'Off'}`;
            button.setAttribute('aria-pressed', String(shown));
            button.style.backgroundColor = shown ? '#36536b' : '';
            button.style.borderColor = shown ? '#83a9c9' : '#606060';
        }
        const body = core.selectedBody;
        const mirror = !!body?.mirrorX;
        this.mirrorButton.textContent = mirror ? 'Mirror X: On' : 'Mirror X: Off';
        this.mirrorButton.setAttribute('aria-pressed', String(mirror));
        this.mirrorButton.style.backgroundColor = mirror ? '#36536b' : '';
        this.mirrorButton.style.borderColor = mirror ? '#83a9c9' : '#606060';
        const contactMode = !!core.contactMode;
        this.contactButton.textContent = contactMode ? 'Contact mode: On' : 'Contact mode: Off';
        this.contactButton.setAttribute('aria-pressed', String(contactMode));
        this.contactButton.style.backgroundColor = contactMode ? '#36536b' : '';
        this.contactButton.style.borderColor = contactMode ? '#83a9c9' : '#606060';
        const loading = core.loading || core.disposed;
        this.contactButton.disabled = loading || (core.bodies.length < 2 && !contactMode);
        const attachArmed = contactMode && !!this.attachArmed;
        this.attachButton.textContent = attachArmed ? 'Attach on drop: On' : 'Attach on drop: Off';
        this.attachButton.setAttribute('aria-pressed', String(attachArmed));
        this.attachButton.style.backgroundColor = attachArmed ? '#36536b' : '';
        this.attachButton.style.borderColor = attachArmed ? '#83a9c9' : '#606060';
        this.attachButton.disabled = loading || !contactMode || core.bodies.length < 2;
        const selectedContact = core.selectedContact;
        const paused = !!selectedContact && selectedContact.enabled === false;
        this.pauseContactButton.textContent = paused ? 'Resume contact' : 'Pause contact';
        this.pauseContactButton.setAttribute('aria-pressed', String(paused));
        this.pauseContactButton.style.backgroundColor = paused ? '#36536b' : '';
        this.pauseContactButton.style.borderColor = paused ? '#83a9c9' : '#606060';
        this.pauseContactButton.disabled = loading || !selectedContact;
        const repinActive = !!this.pendingRepinContact;
        this.repinContactButton.textContent = repinActive ? 'Cancel re-pin' : 'Re-pin contact';
        this.repinContactButton.setAttribute('aria-pressed', String(repinActive));
        this.repinContactButton.style.backgroundColor = repinActive ? '#36536b' : '';
        this.repinContactButton.style.borderColor = repinActive ? '#83a9c9' : '#606060';
        this.repinContactButton.disabled = loading || (!selectedContact && !repinActive);
        this.removeContactButton.disabled = loading || !selectedContact;
        for (const button of [this.floorButton, this.outlineButton]) button.disabled = loading;
        for (const { button } of this.pointGroupButtons.values()) button.disabled = loading;
        this.mirrorButton.disabled = loading || !body;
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

    gizmoSpaceFor(object, mode) {
        if (object.userData.rootController) return mode === 'translate' ? 'world' : 'local';
        if (object.userData.chain) return 'world';
        if (object === this.core.pelvisBone) return mode === 'scale' ? 'local' : 'world';
        return 'local';
    }

    attachGizmoForSelection(mode = null) {
        const object = this.core.selected;
        const info = targetInfo(this.core, object);
        if (!object || !info || info.anchored) {
            if (this.gizmo.object) this.gizmo.detach();
            this.updateTransformTools();
            return;
        }
        if (this.gizmo.object !== object) this.gizmo.attach(object);
        let chosen = mode;
        if (!chosen || !info.allowed.includes(chosen)) {
            chosen = this.preferredMode && info.allowed.includes(this.preferredMode)
                ? this.preferredMode
                : defaultModeFor(this.core, object) ?? info.allowed[0];
        }
        if (!info.allowed.includes(chosen)) chosen = info.allowed[0];
        this.gizmo.setMode(chosen);
        this.gizmo.setSpace(this.gizmoSpaceFor(object, chosen));
        this.updateTransformTools();
    }

    updateTransformTools() {
        const core = this.core;
        const info = targetInfo(core, core.selected);
        for (const [mode, button] of this.transformTools) {
            const allowed = !!info && !info.anchored && info.allowed.includes(mode);
            button.disabled = core.loading || core.disposed || !info || !allowed;
            const active = !button.disabled && this.gizmo.mode === mode;
            button.setAttribute('aria-pressed', String(active));
            button.style.backgroundColor = active ? '#36536b' : '#333';
            button.style.borderColor = active ? '#83a9c9' : '#606060';
            button.style.opacity = button.disabled ? '.45' : '1';
            button.style.cursor = button.disabled ? 'default' : 'pointer';
        }
    }

    updateInfo() {
        if (this.infoOverride) {
            this.info.textContent = this.infoOverride;
            return;
        }
        const contact = this.core.selectedContact;
        const object = this.core.selected;
        const info = targetInfo(this.core, object);
        if (!object || !info) {
            if (contact) {
                const paused = contact.enabled === false || contact._paused;
                this.info.textContent = paused
                    ? `Contact: ${this.contactDescription(contact)} · paused — drag its IK target to pose freely · P or Resume to snap back · Re-pin to move anchor`
                    : `Contact: ${this.contactDescription(contact)} · drag its IK target on surface to slide · drag off surface to pause · Alt-drag to remove · P pause/resume`;
                return;
            }
            this.info.textContent = this.core.contactMode
                ? (this.attachArmed
                    ? 'Attach on drop armed: drag a hand/foot IK target over another body and release on the preview · A disarms · Esc cancels'
                    : DEFAULT_CONTACT_INFO)
                : DEFAULT_INFO;
            return;
        }
        if (info.anchored) {
            const anchoredContact = this.core.contactForChain(object.userData?.poseBody ?? this.core.selectedBody, object.userData?.chain);
            const paused = anchoredContact?.enabled === false;
            this.info.textContent = paused
                ? `${info.label} · contact paused (${this.contactDescription(anchoredContact)}) · drag to pose freely · P resume · Re-pin to move anchor`
                : `${info.label} · contact (${this.contactDescription(anchoredContact)}) · drag to slide · drag off surface to pause · Alt-drag to detach`;
            return;
        }
        const names = { translate: 'W Move', rotate: 'E Rotate', scale: 'R Scale' };
        const partner = this.core.mirrorPartner(object);
        const operations = info.allowed.map(mode => names[mode]).join(' / ');
        this.info.textContent = `${info.label} · ${operations}${partner ? ' · mirror linked' : ''} · drag IK handles directly · Esc cancels drag`;
    }

    setMode(mode) {
        const selected = this.core.selected;
        if (!selected || !['translate', 'rotate', 'scale'].includes(mode)) return false;
        const info = targetInfo(this.core, selected);
        if (!info) return false;
        if (info.anchored) {
            const contact = this.core.contactForChain(selected.userData?.poseBody ?? this.core.selectedBody, selected.userData?.chain);
            this.infoOverride = contact?.enabled === false
                ? `${info.label}: contact is paused. Drag it to pose freely, or resume/Re-pin from the Contacts panel.`
                : `${info.label}: contact is held by IK. Drag it on the other body's surface to slide, drag off the surface to pause, or Alt-drag to detach.`;
            this.updateInfo();
            return false;
        }
        if (!info.allowed.includes(mode)) {
            this.infoOverride = `${info.label}: ${info.reasons?.[mode] ?? `only ${info.allowed.join(', ')} is available`}.`;
            this.updateInfo();
            return false;
        }
        this.infoOverride = '';
        this.preferredMode = mode;
        this.attachGizmoForSelection(mode);
        this.updateInfo();
        return true;
    }

    frameSelection() {
        const object = this.core.selected;
        if (!object || !this.viewport) return;
        const world = object.getWorldPosition(new T.Vector3());
        const radius = object.userData.chain ? .55 : (object.userData.rootController ? .95 : .4);
        this.viewport.frameAt(world, radius);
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
            if (this.dragTransaction && !this.dragTransaction.cancelled) {
                this.cancelActiveDrag();
                const pending = this.pendingHandle;
                if (pending?.transaction) {
                    this.finishDrag(pending.transaction);
                    this.restorePendingHandle();
                }
                return;
            }
            if (this.pendingRepinContact) {
                this.cancelRepin();
                return;
            }
            this.close();
            return;
        }
        // Own Undo/Redo inside the editor so Ctrl+Z cannot fall through to
        // ComfyUI's workflow undo. Text/number fields keep their native edit
        // undo, and an in-progress drag must be finished or cancelled first.
        const target = event.target instanceof Element ? event.target : null;
        const nativeTextEdit = target?.closest('textarea, select, [contenteditable="true"], [contenteditable=""], input:not([type="range"]):not([type="checkbox"]):not([type="radio"]):not([type="color"]):not([type="button"]):not([type="submit"])');
        if (!event.defaultPrevented && (event.ctrlKey || event.metaKey) && !event.altKey && !nativeTextEdit) {
            const key = event.key.toLowerCase();
            const undo = key === 'z' && !event.shiftKey;
            const redo = (key === 'z' && event.shiftKey) || key === 'y';
            if ((undo || redo) && !event.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                event.stopPropagation();
                if (this.dragTransaction) return;
                if (redo) this.core.redo();
                else this.core.undo();
                return;
            }
        }
        if (event.target === this.canvas && ownsWindowKey(event, this.root) && plainEditorKey(event)) {
            const key = event.key.toLowerCase();
            const mode = { w: 'translate', e: 'rotate', r: 'scale' }[key];
            if (mode) {
                event.preventDefault();
                event.stopPropagation();
                this.setMode(mode);
                return;
            }
            if (key === 'm') {
                event.preventDefault();
                event.stopPropagation();
                const body = this.core.selectedBody;
                if (body) this.core.setBodyMirror(body, !body.mirrorX);
                return;
            }
            if (key === 'f') {
                event.preventDefault();
                event.stopPropagation();
                this.frameSelection();
                return;
            }
            if (key === 'c') {
                event.preventDefault();
                event.stopPropagation();
                this.core.setContactMode(!this.core.contactMode);
                return;
            }
            if (key === 'a') {
                event.preventDefault();
                event.stopPropagation();
                this.toggleAttachArmed();
                return;
            }
            if (key === 'p' && this.core.selectedContact) {
                event.preventDefault();
                event.stopPropagation();
                const contact = this.core.selectedContact;
                this.core.setContactEnabled(contact, contact.enabled === false);
                return;
            }
            if ((key === 'delete' || key === 'backspace') && this.core.selectedContact) {
                event.preventDefault();
                event.stopPropagation();
                this.core.deleteContact(this.core.selectedContact);
                return;
            }
        }
        event.stopPropagation();
    }

    bringToFront() {
        if (this.closed) return;
        const z = ++windowZ;
        this.root.style.zIndex = String(z);
        if (this.backdrop) this.backdrop.style.zIndex = String(z - 1);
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
        if (this.hoverFrame) cancelAnimationFrame(this.hoverFrame);
        this.hoverFrame = 0;
        this.core.setHoverObject(null);
        this.core.setHoveredContact(null);
        this.core.clearContactPreview();
        this.pendingRepinContact = null;
        this.contactPanel?.dispose();
        this.contactPanel = null;
        this.attachArmed = false;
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
        try {
            this.backdrop?.remove();
        } catch {
            // ignore
        }
        this.backdrop = null;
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
