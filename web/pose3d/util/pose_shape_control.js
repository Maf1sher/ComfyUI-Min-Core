// DOM panels for the model tree and per-body shape/color/root-size controls.
import { validMHRShape, loadMHRShapeBasis } from '../core/shape_state.js';

export { validMHRShape, loadMHRShapeBasis };

function element(tag, parent, css, text) {
    const item = document.createElement(tag);
    if (css) item.style.cssText = css;
    if (text) item.textContent = text;
    parent?.append(item);
    return item;
}

const buttonStyle = 'background:#333;color:#ddd;border:1px solid #606060;border-radius:4px;padding:4px 7px;cursor:pointer;font:inherit';
const inputStyle = 'background:#202020;color:#eee;border:1px solid #575757;border-radius:3px;box-sizing:border-box;font:inherit';

export class PoseModelTree {
    constructor(parent, onAdd, onDelete, onScene) {
        const panelStyle = 'flex:0 0 auto;min-height:0;display:flex;flex-direction:column;gap:7px;border:1px solid #505050;border-radius:5px;padding:8px;box-sizing:border-box;background:#242424;overflow:hidden';
        this.root = element('aside', parent, panelStyle + ';width:260px;min-width:230px;max-width:42%');
        element('div', this.root, 'font-weight:600', 'Models');
        const actions = element('div', this.root, 'display:flex;gap:5px');
        this.addButton = element('button', actions, buttonStyle + ';flex:1', 'Add body');
        this.addButton.onclick = onAdd;
        this.deleteButton = element('button', actions, buttonStyle + ';flex:1', 'Delete body');
        this.deleteButton.onclick = onDelete;
        this.deleteButton.title = 'Delete the selected body (Undo restores it)';
        this.tree = element('div', this.root, 'flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding-right:3px');
        this.tree.setAttribute('role', 'tree');
        this.tree.setAttribute('aria-label', 'Models');
        this.sceneRow = element('div', this.tree, 'display:flex;gap:3px;align-items:center');
        this.expand = element('button', this.sceneRow, buttonStyle, '▾');
        this.expand.title = 'Collapse / expand models';
        this.expand.setAttribute('aria-expanded', 'true');
        this.sceneButton = element('button', this.sceneRow, buttonStyle + ';text-align:left;flex:1', 'Scene');
        this.sceneButton.setAttribute('role', 'treeitem');
        this.branch = element('div', this.tree, 'margin-left:13px;padding:5px 0 0 10px;border-left:1px solid #666');
        this.branch.setAttribute('role', 'group');
        this.expand.onclick = () => {
            const open = this.branch.hidden;
            this.branch.hidden = !open;
            this.expand.textContent = open ? '▾' : '▸';
            this.expand.setAttribute('aria-expanded', String(open));
        };
        this.sceneButton.onclick = onScene;
        this.setActions(false, false);
    }

    setActions(loading, selected) {
        this.addButton.disabled = loading;
        this.deleteButton.disabled = loading || !selected;
        for (const button of [this.addButton, this.deleteButton]) {
            button.style.opacity = button.disabled ? '.45' : '1';
            button.style.cursor = button.disabled ? 'default' : 'pointer';
        }
    }
}

export class PoseShapePanel {
    constructor(tree, body, core, { onSelect } = {}) {
        this.tree = tree;
        this.body = body;
        this.core = core;
        this.shape = body.shape;
        this.onSelect = onSelect;
        this.entry = element('div', tree.branch, 'margin-bottom:6px');
        this.modelRow = element('div', this.entry, 'display:flex;align-items:center;gap:4px');
        this.modelButton = element('button', this.modelRow, buttonStyle + ';flex:1;min-width:0;text-align:left', '◈ Human mesh');
        this.modelButton.setAttribute('role', 'treeitem');
        this.parameterToggle = element('button', this.modelRow, buttonStyle + ';flex:0 0 26px;padding:4px 0', '+');
        this.parameterToggle.onclick = event => {
            event.stopPropagation();
            this.setExpanded(!this.parametersExpanded);
        };
        this.modelButton.onclick = () => this.onSelect?.();
        this.inspector = element('div', this.entry, 'margin-top:8px;padding:3px 0 0 3px');
        this.inspector.setAttribute('aria-label', 'Body parameters');
        this.rows = [];
        const label = body.label
            ? `◈ ${body.label}`
            : `◈ Human mesh ${String(body.id ?? '').replace(/^body-/, '')} (${body.source})`;
        this.modelButton.textContent = label;
        this.select(false);
        this.setExpanded(false);
        this.buildInspector();
        this.unsubscribe = this.shape.subscribe(exclude => this.syncRows(exclude));
    }

    setExpanded(expanded) {
        this.parametersExpanded = expanded;
        this.inspector.hidden = !expanded;
        this.parameterToggle.textContent = expanded ? '−' : '+';
        this.parameterToggle.setAttribute('aria-expanded', String(expanded));
        this.parameterToggle.title = expanded ? 'Collapse body parameters' : 'Expand body parameters';
        this.parameterToggle.setAttribute('aria-label', this.parameterToggle.title);
    }

    select(selected) {
        this.modelSelected = selected;
        this.modelButton.setAttribute('aria-selected', String(selected));
        this.modelButton.style.backgroundColor = selected ? '#36536b' : '#333';
        this.modelButton.style.borderColor = selected ? '#83a9c9' : '#606060';
    }

    buildInspector() {
        const shape = this.shape;
        const body = this.body;
        const core = this.core;
        this.rows = [];
        this.inspector.replaceChildren();

        const colorRow = element('label', this.inspector, 'display:flex;align-items:center;gap:8px;margin-bottom:10px');
        element('span', colorRow, 'flex:1', 'Body color');
        const colorPicker = this.colorPicker = element('input', colorRow, inputStyle + ';width:56px;height:28px;padding:2px;cursor:pointer');
        colorPicker.type = 'color';
        colorPicker.value = `#${body.material?.color?.getHexString?.() ?? 'd6a85f'}`;
        colorPicker.setAttribute('aria-label', 'Body color');
        colorPicker.title = 'Body material color in the preview and images output';
        colorPicker.oninput = () => core.applyBodyColor(body, colorPicker.value, false);
        colorPicker.onchange = () => core.applyBodyColor(body, colorPicker.value, true);

        const row = element('div', this.inspector, 'margin-bottom:10px');
        const top = element('div', row, 'display:flex;align-items:center;gap:4px;margin-bottom:3px');
        const label = element('label', top, 'flex:1', 'Root size');
        label.title = 'Uniform overall body size; preserves axis proportions set by the Scale gizmo';
        const number = this.rootSizeInput = element('input', top, inputStyle + ';width:66px;padding:3px');
        number.type = 'number';
        number.min = '0.001';
        number.max = '1000';
        number.step = '0.01';
        number.setAttribute('aria-label', 'Root size');
        number.title = label.title;
        const reset = this.rootSizeReset = element('button', top, buttonStyle + ';padding:2px 5px', '↺');
        reset.title = 'Reset overall size to 1; keep axis proportions';
        reset.setAttribute('aria-label', 'Reset root size');
        reset.onclick = () => {
            core.setBodyRootSize(body, 1, true);
            this.syncRootSize(true);
        };
        const slider = this.rootSizeSlider = element('input', row, 'width:100%;margin:0;accent-color:#96b9d7;cursor:ew-resize');
        slider.type = 'range';
        slider.step = '0.01';
        slider.setAttribute('aria-label', 'Root size slider');
        slider.title = label.title;
        number.onfocus = slider.onfocus = slider.onpointerdown = () => core.record();
        slider.oninput = () => core.setBodyRootSize(body, Number(slider.value), false);
        number.oninput = () => {
            if (number.value !== '' && Number.isFinite(number.valueAsNumber) && number.valueAsNumber > 0) {
                core.setBodyRootSize(body, number.valueAsNumber, false);
            }
        };
        const finish = input => {
            const value = input.valueAsNumber;
            if (Number.isFinite(value) && value > 0) core.setBodyRootSize(body, value, true);
            this.syncRootSize(true);
        };
        number.onchange = () => finish(number);
        slider.onchange = () => finish(slider);
        // Reordering tree entries during Undo can blur a focused field.
        // Do not append history from blur while a snapshot is restoring.
        number.onblur = () => this.syncRootSize(true);
        number.onkeydown = event => {
            if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
                number.blur();
                event.stopPropagation();
            }
        };
        this.lastRootSize = undefined;
        this.syncRootSize(true);

        if (!shape.enabled) {
            element('div', this.inspector, 'color:#d9b897;line-height:1.5',
                shape.error ? `Shape controls unavailable: ${shape.error}` : 'Shape controls require the MHR body. Reset pose to switch to MHR.');
            return;
        }

        const actions = element('div', this.inspector, 'display:flex;gap:5px;flex-wrap:wrap;margin-bottom:7px');
        const resetAll = element('button', actions, buttonStyle, 'Reset all');
        resetAll.title = 'Restore the default shape without changing the pose';
        resetAll.onclick = () => shape.setValues(shape.defaults, true);
        const neutral = element('button', actions, buttonStyle, 'Neutral');
        neutral.title = 'Set all 45 MHR identity coefficients to zero';
        neutral.onclick = () => shape.setValues(Array(45).fill(0), true);

        for (const [title, start, count, open] of [['Body', 0, 20, true], ['Head', 20, 20, false], ['Hands', 40, 5, false]]) {
            const details = element('details', this.inspector, 'border-top:1px solid #444;padding-top:5px;margin-bottom:8px');
            details.open = open;
            element('summary', details, 'cursor:pointer;font-weight:600;padding:3px 0 7px', `${title} (${count})`);
            const groupReset = element('button', details, buttonStyle + ';font-size:11px;margin-bottom:5px', `Reset ${title.toLowerCase()}`);
            groupReset.onclick = () => {
                const values = shape.values.slice();
                for (let index = start; index < start + count; index++) values[index] = shape.defaults[index];
                shape.setValues(values, true);
            };
            for (let index = start; index < start + count; index++) {
                const row = element('div', details, 'margin-bottom:7px;padding:3px;border-radius:3px');
                const top = element('div', row, 'display:flex;align-items:center;gap:4px;margin-bottom:2px');
                const label = element('label', top, 'flex:1', `${title} ${String(index - start + 1).padStart(2, '0')}`);
                label.title = `MHR identity coefficient ${index}. Typical range: -3 to 3; imported values are preserved.`;
                const number = element('input', top, inputStyle + ';width:61px;padding:3px');
                number.type = 'number';
                number.min = '-3';
                number.max = '3';
                number.step = '0.01';
                number.setAttribute('aria-label', label.textContent);
                const resetOne = element('button', top, buttonStyle + ';padding:2px 5px', '↺');
                resetOne.title = 'Reset this parameter';
                resetOne.onclick = () => shape.setOne(index, shape.defaults[index], true);
                const slider = element('input', row, 'width:100%;margin:0;accent-color:#96b9d7;cursor:ew-resize');
                slider.type = 'range';
                slider.min = '-3';
                slider.max = '3';
                slider.step = '0.01';
                slider.setAttribute('aria-label', `${label.textContent} slider`);
                slider.oninput = () => shape.setOne(index, Number(slider.value), false);
                slider.onchange = () => shape.finish();
                slider.ondblclick = () => shape.setOne(index, shape.defaults[index], true);
                number.oninput = () => {
                    if (number.value !== '' && number.validity.valid) shape.setOne(index, Number(number.value), false, number);
                };
                number.onchange = () => {
                    const value = number.valueAsNumber;
                    if (Number.isFinite(value)) shape.setOne(index, value, true);
                    else {
                        this.syncRows();
                        shape.finish();
                    }
                };
                number.onkeydown = event => {
                    if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
                        number.blur();
                        event.stopPropagation();
                    }
                };
                this.rows.push({ index, row, number, slider });
            }
        }
        this.syncRows();
    }

    syncRootSize(force = false) {
        if (!this.rootSizeInput) return;
        const scale = this.body.rootControl?.scale;
        if (!scale) return;
        const value = Math.cbrt(scale.x * scale.y * scale.z);
        if (!Number.isFinite(value) || value <= 0) return;
        if (!force && value === this.lastRootSize) return;
        this.lastRootSize = value;
        if (force || document.activeElement !== this.rootSizeInput) this.rootSizeInput.value = String(Number(value.toPrecision(7)));
        this.rootSizeSlider.min = String(Math.min(.1, value));
        this.rootSizeSlider.max = String(Math.max(3, Math.ceil(value)));
        this.rootSizeSlider.value = String(value);
    }

    syncRows(exclude) {
        for (const { index, row, number, slider } of this.rows) {
            const value = this.shape.values[index];
            const limit = Math.max(3, Math.ceil(Math.abs(value)));
            for (const input of [number, slider]) {
                input.min = String(-limit);
                input.max = String(limit);
            }
            slider.value = String(value);
            if (number !== exclude) number.value = value.toFixed(2);
            row.style.backgroundColor = Math.abs(value - this.shape.defaults[index]) > .00001 ? '#303b43' : '';
        }
    }

    dispose() {
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.rows = [];
        this.entry.remove();
    }
}
