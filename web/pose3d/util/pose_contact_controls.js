// Sidebar list and selected-contact controls for the contact mode.
import { contactPointPresets, MIN_CONTACT_OFFSET, MAX_CONTACT_OFFSET } from '../core/pose_contacts.js';

const buttonStyle = 'background:#333;color:#ddd;border:1px solid #606060;border-radius:4px;padding:4px 7px;cursor:pointer;font:inherit';
const inputStyle = 'background:#202020;color:#eee;border:1px solid #575757;border-radius:3px;box-sizing:border-box;font:inherit';
const labelStyle = 'color:#c9d1d9';

function element(tag, parent, css, text) {
    const node = document.createElement(tag);
    if (css) node.style.cssText = css;
    if (text !== undefined) node.textContent = text;
    parent?.append(node);
    return node;
}

function finiteNumber(value, fallback = NaN) {
    if (value === '' || value === null || value === undefined) return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function bodyLabel(body, fallbackId = '') {
    if (!body) return `Human mesh ${String(fallbackId).replace(/^body-/, '')}`;
    return body.label || `Human mesh ${String(body.id ?? '').replace(/^body-/, '')}`;
}

export class PoseContactPanel {
    constructor(parent, core, { onRepin } = {}) {
        this.core = core;
        this.onRepin = onRepin;
        this.root = element(
            'section',
            parent,
            'flex:0 0 auto;display:flex;flex-direction:column;gap:6px;min-height:0;max-height:52%;padding-top:8px;border-top:1px solid #505050',
        );
        this.root.setAttribute('aria-label', 'Contacts');
        element('div', this.root, 'font-weight:600;flex:0 0 auto', 'Contacts');
        this.list = element('div', this.root, 'display:flex;flex-direction:column;gap:3px;min-height:0;max-height:120px;overflow-y:auto;padding-right:2px');
        this.details = element('div', this.root, 'display:flex;flex-direction:column;gap:6px;min-height:0;overflow-y:auto;padding-right:2px');
        this.refresh();
    }

    dispose() {
        this.root?.remove();
    }

    contactTitle(contact) {
        const bodyB = this.core.findBody(contact.b?.body_id);
        return `${contact.a?.chain ?? 'Limb'} → ${bodyLabel(bodyB, contact.b?.body_id)}`;
    }

    contactStatus(contact) {
        if (contact.enabled === false || contact._paused) return { text: 'Paused', color: '#aab2bd' };
        if (contact._reached === false || contact._invalid) return { text: 'Out of reach', color: '#ff7b7b' };
        return { text: 'Active', color: '#78d6a8' };
    }

    refresh() {
        if (!this.root) return;
        const core = this.core;
        const loading = core.loading || core.disposed;
        this.list.replaceChildren();
        if (!core.contacts.length) {
            element('div', this.list, 'color:#8f9aa5;line-height:1.4', 'No contacts. Enable Contact mode and Attach on drop to create one.');
        } else {
            for (const contact of core.contacts) {
                const selected = core.selectedContact === contact;
                const status = this.contactStatus(contact);
                const row = element(
                    'button',
                    this.list,
                    `${buttonStyle};display:flex;align-items:center;gap:5px;width:100%;text-align:left;min-width:0;background:${selected ? '#36536b' : '#2d2d2d'};border-color:${selected ? '#83a9c9' : '#4b4b4b'}`,
                );
                row.type = 'button';
                row.disabled = loading;
                row.setAttribute('aria-pressed', String(selected));
                const name = element('span', row, 'flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', this.contactTitle(contact));
                name.title = this.contactTitle(contact);
                element('span', row, `flex:0 0 auto;font-size:11px;color:${status.color}`, status.text);
                row.onclick = () => {
                    if (core.selectedContact === contact) return;
                    core.selectContact(contact);
                    core.commit();
                };
            }
        }
        this.refreshDetails(loading);
    }

    refreshDetails(loading) {
        this.details.replaceChildren();
        const core = this.core;
        const contact = core.selectedContact && core.contacts.includes(core.selectedContact) ? core.selectedContact : null;
        if (!contact) return;

        const bodyA = core.findBody(contact.a?.body_id);
        const chain = core.findChain(bodyA, contact.a?.chain);
        const status = this.contactStatus(contact);
        const title = element('div', this.details, 'font-weight:600;line-height:1.35;word-break:break-word', this.contactTitle(contact));
        title.title = this.contactTitle(contact);
        const statusLine = element('div', this.details, `font-size:11px;color:${status.color}`, status.text);
        statusLine.setAttribute('role', 'status');

        const actions = element('div', this.details, 'display:flex;flex-wrap:wrap;gap:4px');
        const paused = contact.enabled === false;
        const pauseButton = element('button', actions, buttonStyle, paused ? 'Resume' : 'Pause');
        pauseButton.type = 'button';
        pauseButton.disabled = loading;
        pauseButton.title = paused ? 'Resume the contact and snap the limb back to its anchor (P)' : 'Pause the contact so the limb can be posed freely (P)';
        pauseButton.onclick = () => core.setContactEnabled(contact, paused);
        const repinButton = element('button', actions, buttonStyle, 'Re-pin');
        repinButton.type = 'button';
        repinButton.disabled = loading;
        repinButton.title = 'Click a new anchor point on the other body\'s surface';
        repinButton.onclick = () => this.onRepin?.(contact);
        const removeButton = element('button', actions, buttonStyle, 'Remove');
        removeButton.type = 'button';
        removeButton.disabled = loading;
        removeButton.title = 'Remove this contact (Delete/Backspace)';
        removeButton.onclick = () => core.deleteContact(contact);

        // Surface clearance / offset.
        const clearanceRow = element('div', this.details, 'display:flex;flex-direction:column;gap:3px');
        const clearanceTop = element('div', clearanceRow, 'display:flex;align-items:center;gap:5px');
        const clearanceLabel = element('label', clearanceTop, `flex:1;${labelStyle}`, 'Clearance (m)');
        clearanceLabel.title = 'Signed offset from the other body\'s surface along its normal';
        const clearanceNumber = element('input', clearanceTop, `${inputStyle};width:64px;padding:3px`);
        clearanceNumber.type = 'number';
        clearanceNumber.min = String(MIN_CONTACT_OFFSET);
        clearanceNumber.max = String(MAX_CONTACT_OFFSET);
        clearanceNumber.step = '0.005';
        clearanceNumber.value = Number(contact.b.offset).toFixed(3);
        clearanceNumber.disabled = loading;
        clearanceNumber.setAttribute('aria-label', 'Contact clearance in meters');
        const flipButton = element('button', clearanceTop, `${buttonStyle};padding:3px 6px`, 'Flip');
        flipButton.type = 'button';
        flipButton.disabled = loading;
        flipButton.title = 'Flip the offset direction to the other side of the surface';
        flipButton.onclick = () => core.flipContactNormal(contact);
        const clearanceSlider = element('input', clearanceRow, 'width:100%;margin:0;accent-color:#96b9d7;cursor:ew-resize');
        clearanceSlider.type = 'range';
        clearanceSlider.min = String(MIN_CONTACT_OFFSET);
        clearanceSlider.max = String(MAX_CONTACT_OFFSET);
        clearanceSlider.step = '0.005';
        clearanceSlider.value = String(Math.max(MIN_CONTACT_OFFSET, Math.min(MAX_CONTACT_OFFSET, Number(contact.b.offset))));
        clearanceSlider.disabled = loading;
        clearanceSlider.setAttribute('aria-label', 'Contact clearance slider');
        clearanceSlider.title = clearanceLabel.title;
        const beginClearance = () => core.record();
        clearanceNumber.onfocus = beginClearance;
        clearanceSlider.onfocus = clearanceSlider.onpointerdown = beginClearance;
        clearanceSlider.oninput = () => {
            clearanceNumber.value = Number(clearanceSlider.value).toFixed(3);
            core.setContactOffset(contact, Number(clearanceSlider.value), { finish: false });
        };
        clearanceSlider.onchange = () => core.setContactOffset(contact, Number(clearanceSlider.value), { finish: true });
        clearanceNumber.oninput = () => {
            const value = finiteNumber(clearanceNumber.value);
            if (Number.isFinite(value)) {
                clearanceSlider.value = String(Math.max(MIN_CONTACT_OFFSET, Math.min(MAX_CONTACT_OFFSET, value)));
                core.setContactOffset(contact, value, { finish: false });
            }
        };
        clearanceNumber.onchange = () => {
            const value = finiteNumber(clearanceNumber.value);
            if (!Number.isFinite(value)) {
                clearanceNumber.value = Number(contact.b.offset).toFixed(3);
                return;
            }
            core.setContactOffset(contact, value, { finish: true });
            clearanceNumber.value = Number(contact.b.offset).toFixed(3);
        };
        clearanceNumber.onblur = () => {
            clearanceNumber.value = Number(contact.b.offset).toFixed(3);
        };

        // Limb contact point presets and custom local offset.
        const work = contactPointPresets(bodyA, chain);
        const current = contact.a.local_offset ?? [0, 0, 0];
        const matchPreset = () => work.presets.find(preset => preset.offset.every((value, index) => Math.abs(value - current[index]) < 1e-5)) ?? null;
        const pointRow = element('div', this.details, 'display:flex;flex-direction:column;gap:4px');
        const pointTop = element('div', pointRow, 'display:flex;align-items:center;gap:5px');
        const pointLabel = element('label', pointTop, `flex:1;${labelStyle}`, 'Contact point');
        pointLabel.title = 'Point on the hand/foot that touches the other body';
        const pointSelect = element('select', pointTop, `${inputStyle};flex:1 1 auto;min-width:0;padding:3px`);
        pointSelect.disabled = loading;
        pointSelect.setAttribute('aria-label', 'Contact point preset');
        const currentPreset = matchPreset();
        for (const preset of work.presets) {
            const option = element('option', pointSelect, '', preset.label);
            option.value = preset.id;
        }
        const customOption = element('option', pointSelect, '', 'Custom');
        customOption.value = 'custom';
        pointSelect.value = currentPreset?.id ?? 'custom';
        pointSelect.onchange = () => {
            if (pointSelect.value === 'custom') return;
            const preset = work.presets.find(item => item.id === pointSelect.value);
            if (preset) core.setContactLocalOffset(contact, preset.offset, { finish: true });
        };
        const customRow = element('div', pointRow, 'display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px');
        const axisInputs = ['X', 'Y', 'Z'].map((axis, index) => {
            const wrap = element('label', customRow, 'display:flex;align-items:center;gap:3px;min-width:0;color:#aab2bd;font-size:11px', axis);
            const input = element('input', wrap, `${inputStyle};width:100%;min-width:0;padding:2px 3px`);
            input.type = 'number';
            input.step = '0.005';
            input.min = '-2';
            input.max = '2';
            input.value = Number(current[index] ?? 0).toFixed(3);
            input.disabled = loading;
            input.title = `Local ${axis} offset of the limb contact point in meters`;
            input.setAttribute('aria-label', `Contact point ${axis} offset`);
            input.onchange = () => {
                const next = axisInputs.map(field => finiteNumber(field.value));
                if (next.every(Number.isFinite)) core.setContactLocalOffset(contact, next, { finish: true });
                else this.refresh();
            };
            return input;
        });
        element('div', pointRow, 'font-size:11px;color:#8f9aa5;line-height:1.35', 'Custom offset is relative to the default palm / midfoot point, in limb-local meters.');
    }
}
