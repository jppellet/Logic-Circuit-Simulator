import * as t from "io-ts"
import { ComponentFactory } from "../ComponentFactory"
import { ComponentList } from "../ComponentList"
import { LogicEditor } from "../LogicEditor"
import { NodeManager } from "../NodeManager"
import { RecalcManager } from "../RedrawRecalcManager"
import { SVGRenderingContext } from "../SVGRenderingContext"
import { Serialization } from "../Serialization"
import { TestSuites } from "../TestSuite"
import { UIPermissions } from "../UIPermissions"
import { COLOR_COMPONENT_BORDER, GRID_STEP, TextVAlign, fillTextVAlign, useCompact } from "../drawutils"
import { b, div, mods, span, tooltipContent } from "../htmlgen"
import { S } from "../strings"
import { ArrayFillUsing, ArrayFillWith, InteractionResult, LogicValue, Orientation, Orientations, ParentType, isArray, isString, typeOrUndefined, validateJson } from "../utils"
import { Component, ComponentBase, ComponentRepr, InjectedParams, NodeDesc, NodeGroupDesc, NodeInDesc, NodeOutDesc, NodeRec, defineComponent, groupHorizontal, groupVertical } from "./Component"
import { DrawContext, DrawableParent, EditTools, GraphicsRendering, MenuData, MenuItems } from "./Drawable"
import { Input, InputRepr } from "./Input"
import { NodeIn } from "./Node"
import { Output, OutputRepr } from "./Output"
import { LinkManager, Wire } from "./Wire"
import { XRay } from "./XRay"

type CustomComponentNodeSpec = {
    isIn: boolean,
    id: string,
    name: string,
    side: Orientation,
    numBits: number,
    gridSpan: number,
    sourcePos: [number, number],
    sourceRepr: Record<string, unknown>,
    gridCoord: number,
}

// How custom components are identied in their type
export const CustomComponentPrefix = "custom-"
export const CustomComponentImageWidth = 50
export const CustomComponentImageHeight = 34

// How custom component definitions are stored in JSON
export const CustomComponentDefRepr = t.type({
    id: t.string,
    caption: t.string,
    width: typeOrUndefined(t.number),
    height: typeOrUndefined(t.number),
    hideCaption: typeOrUndefined(t.boolean),
    hideLabels: typeOrUndefined(t.boolean),
    circuit: t.type({
        components: typeOrUndefined(t.record(t.string, t.record(t.string, t.unknown))),
        wires: typeOrUndefined(t.array(Wire.Repr)),
    }),
})

export type CustomComponentDefRepr = t.TypeOf<typeof CustomComponentDefRepr>
type CircuitRepr = CustomComponentDefRepr["circuit"]

class SideNodeInfo {

    private readonly dim: number
    private readonly _nodes: CustomComponentNodeSpec[] = []
    private readonly _actualMarginsPx: number[] = []
    private _totalGridSpan: number = 0

    public constructor(public readonly side: Orientation) {
        this.dim = Orientation.isVertical(side) ? 0 : 1
    }

    public get nodes(): readonly CustomComponentNodeSpec[] {
        return this._nodes
    }

    public addNode(spec: CustomComponentNodeSpec) {
        this._nodes.push(spec)
    }

    public get totalGridSpan() {
        return this._totalGridSpan
    }

    public findPxPerStep() {
        const wantsBigGap = (node: CustomComponentNodeSpec) => node.numBits > 1 && !useCompact(node.numBits)

        // by default, we want a spacing of 2 grid units between nodes,
        // except after a non-compact input of several bits
        const minMargins = []
        for (let i = 1; i < this._nodes.length; i++) {
            const prevNode = this._nodes[i - 1]
            const currNode = this._nodes[i]
            const minMargin = 2 + Number(wantsBigGap(prevNode)) + Number(wantsBigGap(currNode))
            minMargins.push(minMargin)
            const prevEnd = prevNode.sourcePos[this.dim] + (prevNode.gridSpan * GRID_STEP) / 2
            const currStart = currNode.sourcePos[this.dim] - (currNode.gridSpan * GRID_STEP) / 2
            const margin = currStart - prevEnd
            this._actualMarginsPx.push(margin)
        }

        let minPxPerStep = Infinity
        for (let i = 0; i < minMargins.length; i++) {
            const minMarginSteps = minMargins[i]
            const actualMarginPx = this._actualMarginsPx[i]
            const pxPerStep = actualMarginPx / minMarginSteps
            if (pxPerStep < minPxPerStep) {
                minPxPerStep = pxPerStep
            }
        }

        // console.log(`Found pxPerStep ${minPxPerStep} for side ${this.side} with actual margins ${this._actualMarginsPx} and min margins ${minMargins}`)
        return minPxPerStep
    }

    public layout(pxPerStep: number) {
        if (this._nodes.length === 0) {
            return
        }

        for (const node of this._nodes) {
            this._totalGridSpan += node.gridSpan
        }
        const marginsSteps = []
        for (const actualMargin of this._actualMarginsPx) {
            const marginSteps = Math.round(actualMargin / pxPerStep)
            this._totalGridSpan += marginSteps
            marginsSteps.push(marginSteps)
        }

        let startGridOffset = -this._totalGridSpan / 2
        for (let i = 0; i < this._nodes.length; i++) {
            const node = this._nodes[i]
            node.gridCoord = startGridOffset + node.gridSpan / 2
            startGridOffset += node.gridSpan + (marginsSteps[i] ?? 0)
        }

        // console.log(`totalSpan=${this._totalGridSpan}, gridCoords for side ${this.side}:`, this._nodes.map(n => [n.name, n.gridCoord]))
    }
}


const CustomComponentDefDefaults = {
    hideCaption: false,
    hideLabels: false,
} as const

export class CustomComponentDef {

    public customId: string
    public readonly circuit: CircuitRepr
    public readonly insOuts: CustomComponentNodeSpec[]
    public readonly numInputs: number
    public readonly numOutputs: number
    private readonly sideNodeInfo: Record<Orientation, SideNodeInfo> = {
        w: new SideNodeInfo("w"),
        e: new SideNodeInfo("e"),
        n: new SideNodeInfo("n"),
        s: new SideNodeInfo("s"),
    }
    private _caption: string
    private _minGridWidth!: number
    private _minGridHeight!: number
    public userGridWidth: number | undefined
    public userGridHeight: number | undefined
    public hideCaption: boolean
    public hideLabels: boolean

    public constructor(data: CustomComponentDefRepr) {
        this.customId = data.id
        this._caption = data.caption
        this.userGridWidth = data.width
        this.userGridHeight = data.height
        this.circuit = data.circuit

        this.insOuts = []
        let totalIn = 0
        let totalOut = 0
        const components = this.circuit.components ?? {}
        for (const [id, repr_] of Object.entries(components)) {
            const repr = repr_ as ComponentRepr<true, true>
            const isIn = repr.type === "in" && !((repr as InputRepr).isConstant ?? false)
            const isOut = repr.type === "out"
            if (isIn || isOut) {
                const inOutRepr = repr as InputRepr | OutputRepr
                const name = isString(inOutRepr.name) ? inOutRepr.name : (isIn ? "In" : "Out")
                const orient = Orientations.includes(inOutRepr.orient) ? inOutRepr.orient : Orientation.default
                const side = isIn ? Orientation.invert(orient) : orient
                const numBits = Number(inOutRepr.bits ?? 1)
                const sourcePos = (isArray(inOutRepr.pos) && inOutRepr.pos.length === 2 ? inOutRepr.pos.map(Number) : [0, 0]) as [number, number]
                const gridSpan = (numBits - 1) * (useCompact(numBits) ? 1 : 2)
                const nodeSpec: CustomComponentNodeSpec = { isIn, id, name, side, numBits, gridSpan, sourcePos, sourceRepr: inOutRepr, gridCoord: 0 }
                this.insOuts.push(nodeSpec)
                delete components[id] // add them back after 2D sorting
                if (isIn) {
                    totalIn += numBits
                } else {
                    totalOut += numBits
                }
            }
        }
        sortInputsOutputs(this.insOuts)
        for (const spec of this.insOuts) {
            components[spec.id] = spec.sourceRepr
            this.sideNodeInfo[spec.side].addNode(spec)
        }
        // keep the two pairs of opposite sides linked
        const pxPerStepV = Math.min(
            this.sideNodeInfo.w.findPxPerStep(),
            this.sideNodeInfo.e.findPxPerStep(),
        )
        this.sideNodeInfo.w.layout(pxPerStepV)
        this.sideNodeInfo.e.layout(pxPerStepV)
        const pxPerStepH = Math.min(
            this.sideNodeInfo.n.findPxPerStep(),
            this.sideNodeInfo.s.findPxPerStep(),
        )
        this.sideNodeInfo.n.layout(pxPerStepH)
        this.sideNodeInfo.s.layout(pxPerStepH)

        this.numInputs = totalIn
        this.numOutputs = totalOut

        this.updateMinSize()

        this.hideCaption = data.hideCaption ?? CustomComponentDefDefaults.hideCaption
        this.hideLabels = data.hideLabels ?? CustomComponentDefDefaults.hideLabels
    }

    private updateMinSize() {
        const marginStep = 1.5
        this._minGridWidth = Math.max(4,
            Math.round(1.25 * this.caption.length) + 2,
            Math.max(this.sideNodeInfo.n.totalGridSpan, this.sideNodeInfo.s.totalGridSpan) + 2 * marginStep
        )
        this._minGridHeight = Math.max(4, Math.max(this.sideNodeInfo.e.totalGridSpan, this.sideNodeInfo.w.totalGridSpan) + 2 * marginStep)
    }

    public toJSON(): CustomComponentDefRepr {
        return {
            id: this.customId,
            caption: this._caption,
            width: this.userGridWidth === undefined ? undefined : this.userGridWidth,
            height: this.userGridHeight === undefined ? undefined : this.userGridHeight,
            hideCaption: this.hideCaption === CustomComponentDefDefaults.hideCaption ? undefined : this.hideCaption,
            hideLabels: this.hideLabels === CustomComponentDefDefaults.hideLabels ? undefined : this.hideLabels,
            circuit: this.circuit,
        }
    }

    public get id() {
        return CustomComponentPrefix + this.customId
    }

    public get caption() {
        return this._caption
    }

    public get minGridWidth() {
        return this._minGridWidth
    }

    public get minGridHeight() {
        return this._minGridHeight
    }

    public doSetCaption(caption: string) {
        this._caption = caption
        this.updateMinSize()
    }

    // ComponentMaker interface
    public isValid() { return true }
    public get type() { return CustomComponentPrefix + this.customId }

    public uses(type: string, alsoIndirect: false | [true, ComponentFactory]): boolean {
        const compReprs = this.circuit.components
        if (compReprs === undefined) {
            return false
        }
        const whitelist: string[] = []
        for (const compRepr of Object.values(compReprs)) {
            const compType = String(compRepr.type)
            if (compType === type) {
                return true
            } else if (alsoIndirect !== false && compType.startsWith(CustomComponentPrefix) && !whitelist.includes(compType)) {
                const factory = alsoIndirect[1]
                // maybe this other custom component uses the type
                const customId = compType.substring(CustomComponentPrefix.length)
                if (factory.getCustomDef(customId)?.uses(type, alsoIndirect) ?? false) {
                    return true
                }
                whitelist.push(compType)
            }
        }
        return false
    }

    public make(parent: DrawableParent): Component {
        const comp = new CustomComponent(parent, this)
        parent.components.add(comp)
        return comp
    }

    public makeFromJSON(parent: DrawableParent, data: Record<string, unknown>): Component | undefined {
        const validated = validateJson(data, CustomComponentRepr, "CustomComponent")
        if (validated === undefined) {
            return undefined
        }
        const comp = new CustomComponent(parent, this, validated)
        parent.components.add(comp)
        return comp
    }

    public makeButtonSVG() {
        const width = CustomComponentImageWidth
        const height = CustomComponentImageHeight
        const g = new SVGRenderingContext(width, height)

        // frame
        g.rect(10, 2, 30, 30)
        g.strokeStyle = "currentColor"
        g.lineWidth = 2
        g.stroke()

        // in/out
        const maxHeight = 24
        const stdSep = 6
        const drawInsOuts = (n: number, left: number, right: number) => {
            const sep = ((n - 1) * stdSep <= maxHeight) ? stdSep : maxHeight / (n - 1)
            const top = height / 2 - (n - 1) * sep / 2
            for (let i = 0; i < n; i++) {
                const y = top + i * sep
                g.moveTo(left, y)
                g.lineTo(right, y)
            }
        }
        g.lineWidth = 1
        const maxDrawnIO = 10
        drawInsOuts(Math.min(maxDrawnIO, this.numInputs), 2, 10)
        drawInsOuts(Math.min(maxDrawnIO, this.numOutputs), 40, 48)
        g.stroke()

        // caption
        let drawCaption = this._caption
        let shortened = false

        // eslint-disable-next-line no-constant-condition
        while (true) {
            let fontSize = 15
            g.font = `${fontSize}px sans-serif`
            const textWidth = g.measureText(drawCaption).width
            const scale = (width - 24) / textWidth
            if (scale < 1) {
                fontSize = Math.floor(scale * fontSize)
                g.font = `${fontSize}px sans-serif`
            }
            if (fontSize >= 8) {
                g.fillStyle = "currentColor"
                g.textAlign = "center"
                fillTextVAlign(g, TextVAlign.middle, drawCaption + (shortened ? "." : ""), width / 2, height / 2)
                break
            }
            // else, try again with a shorter caption
            drawCaption = drawCaption.slice(0, -1)
            shortened = true
        }

        return g.getSvg()
    }

    // ComponentDef creation
    public toStandardDef() {
        return defineComponent(CustomComponentPrefix + this.customId, true, true, {
            idPrefix: this.customId,
            button: { imgWidth: 50 },
            valueDefaults: {},
            size: () => ({
                gridWidth: Math.max(this._minGridWidth, this.userGridWidth ?? 0),
                gridHeight: Math.max(this._minGridHeight, this.userGridHeight ?? 0),
            }),
            makeNodes: ({ gridWidth, gridHeight }) => {
                const right = gridWidth / 2 + 1
                const left = -right
                const bottom = gridHeight / 2 + 1
                const top = -bottom
                const make = (spec: CustomComponentNodeSpec): NodeDesc | NodeGroupDesc<NodeDesc> => {
                    const { side, numBits } = spec
                    const [x, y] = (() => {
                        switch (side) {
                            case "e": return [right, spec.gridCoord]
                            case "w": return [left, spec.gridCoord]
                            case "n": return [spec.gridCoord, top]
                            case "s": return [spec.gridCoord, bottom]
                        }
                    })()
                    return numBits === 1
                        ? [x, y, side]
                        : Orientation.isVertical(side)
                            ? groupHorizontal(side, x, y, numBits)
                            : groupVertical(side, x, y, numBits)
                }

                const ins: NodeRec<NodeInDesc> = {}
                const outs: NodeRec<NodeOutDesc> = {}
                for (const spec of this.insOuts) {
                    // console.log(`Making node for ${spec.name} (${spec.isIn ? "in" : "out"})`, spec);
                    (spec.isIn ? ins : outs)[spec.name] = make(spec)
                }
                return { ins, outs }
            },
            initialValue: () => ArrayFillWith(false as LogicValue, this.numOutputs),
        })
    }
}

export const CustomComponentRepr =
    t.intersection([
        ComponentRepr(true, true),
        t.type({
            hideCaption: typeOrUndefined(t.boolean),
            hideLabels: typeOrUndefined(t.boolean),
        }),
    ], "CustomComponent")

export type CustomComponentRepr = t.TypeOf<typeof CustomComponentRepr>


export class CustomComponent extends ComponentBase<CustomComponentRepr, LogicValue[]> implements DrawableParent {


    /// Base public properties ///

    private _customDef: CustomComponentDef
    public get customDef() { return this._customDef }
    public readonly numInputs: number
    public readonly numOutputs: number
    private _hideCaption: boolean | undefined
    public get hideCaption() { return this._hideCaption ?? this.customDef.hideCaption }
    private _hideLabels: boolean | undefined
    public get hideLabels() { return this._hideLabels ?? this.customDef.hideLabels }

    /// DrawableParent implementation ///

    public get type(): ParentType { return ParentType.CUSTOM_COMPONENT }
    public isMainEditor(): this is LogicEditor { return false }
    public get editor() { return this.parent.editor }
    public get mode() { return this.parent.mode }

    public readonly components = new ComponentList()
    public readonly testSuites: TestSuites = new TestSuites(this)
    public readonly nodeMgr = new NodeManager()
    public readonly linkMgr: LinkManager = new LinkManager(this)
    public readonly recalcMgr = new RecalcManager()

    private _ifEditing: EditTools | undefined = undefined
    public get ifEditing() { return this._ifEditing }
    public stopEditingThis() { this._ifEditing = undefined }
    public startEditingThis(tools: EditTools) { this._ifEditing = tools }

    public readonly componentCreationParams: InjectedParams = { isXRay: false }

    /// Other internals ///

    private _subcircuitInputs: Input[] = []
    private _subcircuitOutputs: Output[] = []
    private _cachedXRayKey: string | undefined = undefined

    public constructor(parent: DrawableParent, customDef: CustomComponentDef, saved?: CustomComponentRepr) {
        super(parent, customDef.toStandardDef().from(parent), saved)
        this._customDef = customDef
        this.numInputs = this.inputs._all.length
        this.numOutputs = this.outputs._all.length

        const error = Serialization.loadCircuitForCustomComponent(this, customDef.circuit)
        if (error !== undefined) {
            console.error("Failed to load custom component:", error)
            this.setInvalid()
        }

        this._hideCaption = saved?.hideCaption
        this._hideLabels = saved?.hideLabels
    }

    /**
     * Called by Serialization.loadCircuitOfCustomComponent after successfully loading a circuit;
     * can be seen as the rest of the constructor. It sets up the input and output nodes of this
     * CustomComponent according to the properties of the loaded Input/Output components.
     */
    public circuitDidLoad() {
        this._subcircuitInputs.length = 0
        this._subcircuitOutputs.length = 0
        let iIn = 0
        for (const comp of this.components.all()) {
            // assume they have been kept in the right order
            if (comp instanceof Input && !comp.isConstant) {
                this._subcircuitInputs.push(comp)
                comp.isCustomComponentInput = true
                const nodes = comp.outputs._all
                const num = nodes.length
                if (num === 1 && comp.isLinkedToSomeClock) {
                    this.inputs._all[iIn].isClock = true
                }
                for (let i = 0; i < num; i++) {
                    const j = iIn + i
                    if (j >= this.numInputs) {
                        // we have more input components than actual inputs for this
                        // custom components; this means we are restoring a saved editor
                        // state where some input was added, so we needn't update our
                        // input node now
                        break
                    }
                    this.inputs._all[j].prefersSpike = comp.isPushButton
                }
                iIn += num
            } else if (comp instanceof Output) {
                this._subcircuitOutputs.push(comp)
            }
        }
    }

    public override toStringDetails() {
        return this.customDef?.customId ?? ""
    }

    public toJSON() {
        return {
            ...this.toJSONBase(),
            hideCaption: this._hideCaption,
            hideLabels: this._hideLabels,
        }
    }

    protected override jsonType() {
        return CustomComponentPrefix + this.customDef.customId
    }

    protected override makeClone(setSpawning: boolean): CustomComponent {
        const repr = this.toNodelessJSON()
        const clone = new CustomComponent(this.parent, this.customDef, repr)
        this.parent.components.add(clone)
        if (setSpawning) {
            clone.setSpawning()
        }
        return clone
    }

    public updateFromDef() {
        // we need to recreate it to regenerate the properties from the new def
        const newDef = this.editor.factory.getCustomDef(this._customDef.customId)
        if (newDef === undefined) {
            console.warn("New custom component definition not found, using old one, but trouble is ahead")
        } else {
            this._customDef = newDef
        }
        this.replaceWithComponent(this.makeClone(false))
    }

    protected doRecalcValue(): LogicValue[] {
        this.syncSubcircuitInputsFromOuterInputs()
        this.recalcMgr.recalcAndPropagateIfNeeded()

        const outputs: LogicValue[] = []
        for (const outputComp of this._subcircuitOutputs) {
            outputs.push(...outputComp.value)
        }
        return outputs
    }

    private syncSubcircuitInputsFromOuterInputs() {
        let bitOffset = 0
        for (const inputComp of this._subcircuitInputs) {
            const numBits = inputComp.numBits
            if (bitOffset + numBits > this.numInputs) {
                // we have more input components than actual inputs for this in the current
                // editing state, so we just skip the rest
                break
            }
            inputComp.setValue(ArrayFillUsing(i => this.inputs._all[bitOffset + i].value, numBits))
            inputComp.propagateCurrentValue()
            bitOffset += numBits
        }
    }

    protected override propagateValue(newValue: LogicValue[]) {
        this.outputValues(this.outputs._all, newValue)
    }

    public override makeTooltip() {
        const s = S.Components.Custom.tooltip
        return tooltipContent(mods(b(this.customDef.caption), span(s.titleSuffix)), mods(
            div(s.desc),
        ))
    }


    // TODO tooltip

    protected override doDraw(g: GraphicsRendering, ctx: DrawContext): void {
        super.doDrawDefault(g, ctx, {
            skipNodeLabels: this.hideLabels,
            drawInsideText: this.hideCaption ? () => { /* Do nothing */ } : () => {
                g.font = `bold 18px sans-serif`
                g.fillStyle = COLOR_COMPONENT_BORDER
                g.textAlign = "center"
                fillTextVAlign(g, TextVAlign.middle, this.customDef.caption, this.posX, this.posY)
            },
        })
    }

    protected override xrayScale() {
        const { bounds: innerBounds, key: xrayKey } = this.getInnerCircuitBoundsAndKey()
        if (this._cachedXRayKey !== xrayKey) {
            this.invalidateXRay()
            this._cachedXRayKey = xrayKey
        }
        const innerWidth = Math.max(1, innerBounds.right - innerBounds.left)
        const innerHeight = Math.max(1, innerBounds.bottom - innerBounds.top)
        const padding = 8
        const scale = Math.min(
            0.6,
            Math.max(0.05, (this.unrotatedWidth - padding) / innerWidth),
            Math.max(0.05, (this.unrotatedHeight - padding) / innerHeight),
        )
        // console.log(`xrayScale: innerWidth=${innerWidth}, innerHeight=${innerHeight}, unrotatedWidth=${this.unrotatedWidth}, unrotatedHeight=${this.unrotatedHeight}, scale=${scale}`)
        return scale
    }

    protected override makeXRay(level: number, scale: number, link: boolean) {
        this.syncSubcircuitInputsFromOuterInputs()
        this.recalcMgr.recalcAndPropagateIfNeeded()

        const { xray } = this.parent.editor.newXRay(this, level, scale)
        const { outs } = this.makeXRayNodes(xray, link)
        const liveComponents = [...this.components.all()]
        const repr = Serialization.buildComponentsAndWireObject(liveComponents, this.testSuites.suites, undefined)
        const error = Serialization.loadCircuit(xray, repr, "none", {
            immediateWirePropagation: true,
            skipMigration: true,
        })
        if (error !== undefined) {
            console.error("Failed to create xray for custom component:", error)
            return undefined
        }

        const outputMirrorNodes = flattenXRayNodes<NodeIn>(Object.values(outs))
        this.rewireXRayBoundaryComponents(xray, outputMirrorNodes)

        const xrayComponents = [...xray.components.all()].filter(comp => !this.isXRayBoundaryComponent(comp))
        const { bounds } = this.getInnerCircuitBoundsAndKey(xrayComponents)
        const centerX = (bounds.left + bounds.right) / 2
        const centerY = (bounds.top + bounds.bottom) / 2
        for (const comp of xrayComponents) {
            comp.setPosition(comp.posX - centerX, comp.posY - centerY, false)
        }
        xray.recalcMgr.recalcAndPropagateIfNeeded()
        return xray
    }

    protected override makeComponentSpecificContextMenuItems(): MenuItems {
        const s = S.Components.Custom.contextMenu

        return [
            ["mid", MenuData.item("connect", s.ChangeCircuit, () => {
                this.tryOpenEditor()
            }, { shortcut: "↩︎" })],
            ["mid", MenuData.item("pen", s.ChangeName, () => {
                this.editor.factory.runChangeCustomComponentCaptionDialog(this.customDef)
            })],
            ["mid", MenuData.item("dimensions", s.ChangeSize, () => {
                const currentValue = this.unrotatedWidth / GRID_STEP + " × " + this.unrotatedHeight / GRID_STEP
                this.editor.factory.runChangeCustomComponentSizeDialog(this.customDef, currentValue)
            })],
            ["mid", MenuData.sep()],
            ["mid", MenuData.item(!this.hideCaption ? "check" : "none", s.ShowCaption, () => {
                const newValue = !this.hideCaption
                this._hideCaption = newValue === this.customDef.hideCaption ? undefined : newValue
                this.requestRedraw({ why: "caption visibility changed" })
            })],
            ["mid", MenuData.item(!this.hideLabels ? "check" : "none", s.ShowNodeLabels, () => {
                const newValue = !this.hideLabels
                this._hideLabels = newValue === this.customDef.hideLabels ? undefined : newValue
                this.requestRedraw({ why: "labels visibility changed" })
            })],
            ["mid", MenuData.item("none", s.SetAsDefault, () => {
                const def = this.customDef
                def.hideCaption = this.hideCaption
                def.hideLabels = this.hideLabels
                this._hideCaption = undefined
                this._hideLabels = undefined
                this.editor.components.updateCustomComponents(def.customId)
                this.requestRedraw({ why: "captions and labels visibility changed" })
            })],
            ["mid", MenuData.item("none", s.ResetToDefault, () => {
                this._hideCaption = undefined
                this._hideLabels = undefined
                this.requestRedraw({ why: "captions and labels visibility changed" })
            })],
            ["mid", MenuData.sep()],
            ...this.makeForceOutputsContextMenuItem(),
        ]
    }

    public override keyDown(e: KeyboardEvent): void {
        if (e.key === "Enter" && !e.altKey) {
            this.tryOpenEditor()
        } else {
            super.keyDown(e)
        }
    }

    public override pointerDoubleClicked(e: PointerEvent) {
        const result = super.pointerDoubleClicked(e)
        if (result.isChange) {
            return result
        }
        return this.tryOpenEditor()

    }

    private tryOpenEditor(): InteractionResult {
        const s = S.Components.Custom.messages

        let showOnly
        if (!UIPermissions.canModifyCustomComponents(this.editor) || (showOnly = this.editor.options.showOnly) !== undefined && !showOnly.includes(this._customDef.id)) {
            alert(s.CannotBeModified)
            return InteractionResult.NoChange
        }

        if (!(this.editor.editorRoot instanceof LogicEditor)) {
            alert(s.NotInMainEditor)
            return InteractionResult.NoChange
        }

        this.editor.setEditorRoot(this)
        this.editor.editTools.undoMgr.takeSnapshot()
        return InteractionResult.SimpleChange
    }

    private rewireXRayBoundaryComponents(xray: XRay, outputMirrorNodes: NodeIn[]) {
        let inputBitOffset = 0
        for (const inputComp of this._subcircuitInputs) {
            const clonedInput = xray.components.get(inputComp.ref ?? "") as Input | undefined
            if (clonedInput === undefined) {
                inputBitOffset += inputComp.numBits
                continue
            }
            for (let i = 0; i < inputComp.numBits; i++) {
                const mirrorNode = this.inputs._all[inputBitOffset + i].xrayInsideNode
                if (mirrorNode === undefined) {
                    continue
                }
                for (const wire of [...clonedInput.outputs.Out[i].outgoingWires]) {
                    wire.setStartNode(mirrorNode)
                }
            }
            xray.components.tryDelete(clonedInput)
            inputBitOffset += inputComp.numBits
        }

        let outputBitOffset = 0
        for (const outputComp of this._subcircuitOutputs) {
            const clonedOutput = xray.components.get(outputComp.ref ?? "") as Output | undefined
            if (clonedOutput === undefined) {
                outputBitOffset += outputComp.numBits
                continue
            }
            for (let i = 0; i < outputComp.numBits; i++) {
                const wire = clonedOutput.inputs.In[i].incomingWire
                const mirrorNode = outputMirrorNodes[outputBitOffset + i]
                if (wire !== null && mirrorNode !== undefined) {
                    wire.setEndNode(mirrorNode)
                }
            }
            xray.components.tryDelete(clonedOutput)
            outputBitOffset += outputComp.numBits
        }
    }

    private isXRayBoundaryComponent(comp: Component) {
        return comp instanceof Output || comp instanceof Input && !comp.isConstant
    }

    private getInnerCircuitBoundsAndKey(components: readonly Component[] = [...this.components.all()].filter(comp => !this.isXRayBoundaryComponent(comp))) {
        let left = Infinity
        let top = Infinity
        let right = -Infinity
        let bottom = -Infinity
        const keyParts: string[] = []

        for (const comp of components) {
            const halfWidth = comp.width / 2
            const halfHeight = comp.height / 2
            left = Math.min(left, comp.posX - halfWidth)
            top = Math.min(top, comp.posY - halfHeight)
            right = Math.max(right, comp.posX + halfWidth)
            bottom = Math.max(bottom, comp.posY + halfHeight)
            keyParts.push(`${comp.ref ?? "?"}:${comp.posX}:${comp.posY}:${comp.orient}:${comp.constructor.name}`)
        }

        if (left === Infinity) {
            left = top = -10
            right = bottom = 10
        }

        return {
            bounds: { left, top, right, bottom },
            key: `${keyParts.join("|")}#${this.linkMgr.wires.length}`,
        }
    }

}

function flattenXRayNodes<T>(items: unknown[]): T[] {
    const flat: T[] = []
    const visit = (item: unknown) => {
        if (isArray(item)) {
            for (const elem of item) {
                visit(elem)
            }
        } else {
            flat.push(item as T)
        }
    }
    for (const item of items) {
        visit(item)
    }
    return flat
}


function sortInputsOutputs(insOuts: CustomComponentNodeSpec[]) {
    const orientValue = {
        w: 0,
        e: 1,
        n: 2,
        s: 3,
    }
    const criterion = (spec: CustomComponentNodeSpec) => {
        return Orientation.isVertical(spec.side)
            // top and bottom nodes, sort by growing x coordinate (sourcePos[0])
            ? spec.sourcePos[0]
            // left and right nodes, sort by growing y coordinate (sourcePos[1])
            : spec.sourcePos[1]
    }
    insOuts.sort((a, b) => {
        return orientValue[a.side] - orientValue[b.side] || criterion(a) - criterion(b)
    })
}

