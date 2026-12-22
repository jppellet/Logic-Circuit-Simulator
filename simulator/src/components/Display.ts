import * as t from "io-ts"
import { COLOR_UNKNOWN, ColorString, TextVAlign, colorCompsRGB, colorForFraction, displayValuesFromArray, fillTextVAlign, formatWithRadix, useCompact } from "../drawutils"
import { b, div, emptyMod, mods, tooltipContent } from "../htmlgen"
import { S } from "../strings"
import { InteractionResult, Mode, Orientation, Unknown, isUnknown, typeOrUndefined } from "../utils"
import { ComponentName, ComponentNameRepr, ParametrizedComponentBase, Repr, ResolvedParams, defineParametrizedComponent, groupVertical, param } from "./Component"
import { DrawContext, DrawableParent, GraphicsRendering, MenuData, MenuItems } from "./Drawable"

const AllowedBitLengthsForFloatingPoint = [16, 32] as const

export const DisplayDef =
    defineParametrizedComponent("display", true, false, {
        variantName: ({ bits }) => `display-${bits}`,
        idPrefix: "disp",
        button: { imgWidth: 32 },
        repr: {
            bits: typeOrUndefined(t.number),
            name: ComponentNameRepr,
            dec: typeOrUndefined(t.boolean),
            radix: typeOrUndefined(t.number),
            decBits: typeOrUndefined(t.number),
            showAsUnknown: typeOrUndefined(t.boolean),
            reverse: typeOrUndefined(t.boolean),
        },
        valueDefaults: {
            decimalNumber: false,
            radix: 10,
            numDecimalBits: 0,
            showAsUnknown: false,
            reverseBits: false,
        },
        params: {
            bits: param(4, [3, 4, 8, 16, 32]),
        },
        validateParams: ({ bits }) => ({
            numBits: bits,
        }),
        size: ({ numBits }) => ({
            gridWidth: Math.min(13, 2 + Math.ceil(numBits / 2)),
            gridHeight: useCompact(numBits) ? numBits : 2 * numBits,
        }),
        makeNodes: ({ numBits, gridWidth }) => {
            const inX = -gridWidth / 2 - 1
            return {
                ins: {
                    In: groupVertical("w", inX, 0, numBits),
                },
            }
        },
        initialValue: (saved, { numBits }): DisplayValue =>
            ({ binaryString: repeatString("0", numBits), displayValue: "0", color: colorForFraction(0) }),
    })


export type DisplayRepr = Repr<typeof DisplayDef>
export type DisplayParams = ResolvedParams<typeof DisplayDef>
export type DisplayValue = { binaryString: string, displayValue: string, color: ColorString }

type DisplayOptions = { decimal: true, numDecimalDigits: number } | { decimal: false, radix: number }

export class Display extends ParametrizedComponentBase<DisplayRepr> {

    public readonly numBits: number
    private _name: ComponentName
    private _decimalNumber: boolean
    private _radix: number // if not a decimal number - 10, -10 (signed), 16, 8
    private _numDecimalDigits: number // if a decimal number - 0 is floating
    private _showAsUnknown: boolean
    private _reverseBits: boolean

    public constructor(parent: DrawableParent, params: DisplayParams, saved?: DisplayRepr) {
        super(parent, DisplayDef.with(params), saved)

        this.numBits = params.numBits

        this._name = saved?.name ?? undefined
        this._decimalNumber = saved?.dec ?? DisplayDef.aults.decimalNumber
        this._numDecimalDigits = saved?.decBits ?? DisplayDef.aults.numDecimalBits
        this._radix = saved?.radix ?? DisplayDef.aults.radix
        this._showAsUnknown = saved?.showAsUnknown ?? DisplayDef.aults.showAsUnknown
        this._reverseBits = saved?.reverse ?? DisplayDef.aults.reverseBits

        if (this._decimalNumber) {
            if (
                (this._numDecimalDigits === 0 && !AllowedBitLengthsForFloatingPoint.includes(this.numBits))
                || (this._numDecimalDigits < 0 || this._numDecimalDigits > this.numBits)
            ) {
                // cancel floating-point representation
                this._decimalNumber = false
            }
        }
    }

    public toJSON() {
        return {
            ...this.toJSONBase(),
            bits: this.numBits === DisplayDef.aults.bits ? undefined : this.numBits,
            name: this._name,
            dec: this._decimalNumber === DisplayDef.aults.decimalNumber ? undefined : this._decimalNumber,
            radix: this._radix === DisplayDef.aults.radix || this._decimalNumber ? undefined : this._radix,
            decBits: this._numDecimalDigits === DisplayDef.aults.numDecimalBits || !this._decimalNumber ? undefined : this._numDecimalDigits,
            showAsUnknown: this._showAsUnknown === DisplayDef.aults.showAsUnknown ? undefined : this._showAsUnknown,
            reverse: this._reverseBits === DisplayDef.aults.reverseBits ? undefined : this._reverseBits,
        }
    }

    private get showAsUnknown() {
        return this._showAsUnknown || this.parent.editor.options.hideOutputColors
    }

    public override makeTooltip() {
        const s = S.Components.Display.tooltip
        const radixStr = (() => {
            switch (this._radix) {
                case 2: return s.RadixBinary
                case 10: return s.RadixDecimal
                case -10: return s.RadixSignedDecimal
                case 16: return s.RadixHexadecimal
                default: return s.RadixGeneric.expand({ radix: this._radix })
            }
        })()

        const v = this.value
        const sParams = { numBits: this.numBits, radixStr }
        return tooltipContent(s.title.expand(sParams), mods(
            div(s.desc[0].expand(sParams) + " ", b(v.binaryString), s.desc[1]),
            !isUnknown(v.displayValue) || this.showAsUnknown
                ? emptyMod
                : div(s.CurrentlyUndefined)
        ))
    }

    protected doRecalcValue() {
        const mostSignificantFirst = this._reverseBits
        const [rawBinaryString, intValue] = displayValuesFromArray(this.inputValues(this.inputs.In), mostSignificantFirst)
        if (isUnknown(intValue) || this.showAsUnknown) {
            return { binaryString: rawBinaryString, displayValue: Unknown, color: COLOR_UNKNOWN }
        }

        if (this._decimalNumber) {
            const isFloating = AllowedBitLengthsForFloatingPoint.includes(this.numBits) && (this._numDecimalDigits === 0 || this._numDecimalDigits > this.numBits)
            if (isFloating) {
                let displayValue: string = ""
                let binaryString: string = ""
                if (this.numBits === 32) {
                    displayValue = parseFloat32(intValue).toString()
                    binaryString = rawBinaryString[0] + " " + rawBinaryString.slice(1, 9) + " " + rawBinaryString.slice(9)
                } else if (this.numBits === 16) {
                    displayValue = parseFloat16(intValue).toString()
                    binaryString = rawBinaryString[0] + " " + rawBinaryString.slice(1, 6) + " " + rawBinaryString.slice(6)
                }
                return { binaryString, displayValue, color: colorForFraction(0) }
            } else if (this._numDecimalDigits <= this.numBits) {
                const intPart = intValue >> this._numDecimalDigits
                const fracPart = intValue & ((1 << this._numDecimalDigits) - 1)
                const decimalFraction = fracPart / (2 ** this._numDecimalDigits)
                const fractionalDigits = decimalFraction.toString().slice(2)
                const displayValue = fractionalDigits.length === 0 ? `${intPart}.0` : `${intPart}.${fractionalDigits}`
                const numIntDigits = this.numBits - this._numDecimalDigits
                const binaryString = rawBinaryString.slice(0, numIntDigits) + "." + rawBinaryString.slice(numIntDigits)
                return { binaryString, displayValue, color: colorForFraction(0) }
            }
        }

        // not a fixed- or floating-point decimal number
        const displayValue = formatWithRadix(intValue, this._radix, this.numBits)
        const maxValue = (1 << this.inputs.In.length) - 1
        const fraction = intValue / maxValue
        const color = colorForFraction(fraction)
        const binaryString = this._radix < 0 ? rawBinaryString[0] + " " + rawBinaryString.slice(1) : insertSpaces(rawBinaryString, this._radix)[1]
        return { binaryString, displayValue, color }
    }

    protected override doDraw(g: GraphicsRendering, ctx: DrawContext) {
        const v = this.value

        this.doDrawDefault(g, ctx, {
            background: v.color,
            skipNodeLabels: true,
            componentName: [this._name, true, v.displayValue],
            drawInsideText: (ctx, { width, height }) => {
                const isVertical = Orientation.isVertical(this.orient)
                const availableWidth = isVertical ? height : width
                const backColorComps = colorCompsRGB(v.color)
                const textColor = ColorString(backColorComps[0] + backColorComps[1] + backColorComps[2] > 3 * 127 ? 0 : 0xFF)
                g.fillStyle = textColor
                g.textAlign = "center"

                if (!this.showAsUnknown) {
                    g.font = `bold ${fontSizeFillingWidth(availableWidth, v.binaryString, 10, g)}px sans-serif`
                    fillTextVAlign(g, TextVAlign.middle, v.binaryString, this.posX, this.posY + (isVertical ? -width / 2 + 7 : -height / 2 + 8))
                }

                const maxSize = this.numBits === 4 && this._radix === 8 ? 16 : 18
                g.font = `bold ${fontSizeFillingWidth(availableWidth, v.displayValue, maxSize, g)}px sans-serif`
                fillTextVAlign(g, TextVAlign.middle, v.displayValue, this.posX, this.posY + (isVertical ? 6 : 0))
            },
        })
    }


    public override pointerDoubleClicked(e: PointerEvent) {
        const superChange = super.pointerDoubleClicked(e)
        if (superChange.isChange) {
            return superChange // already handled
        }
        const mode = this.parent.mode
        if (mode >= Mode.FULL && e.altKey) {
            this.doSetShowAsUnknown(!this._showAsUnknown)
            return InteractionResult.SimpleChange
        } else if (mode >= Mode.DESIGN && !this._decimalNumber) {
            this.doSetDisplay({ decimal: false, radix: this._radix === 10 ? 16 : 10 })
            return InteractionResult.SimpleChange
        }
        return InteractionResult.NoChange
    }

    private doSetName(name: ComponentName) {
        this._name = name
        this.requestRedraw({ why: "name changed" })
    }

    private doSetShowAsUnknown(showAsUnknown: boolean) {
        this._showAsUnknown = showAsUnknown
        this.requestRedraw({ why: "display as unknown changed" })
        this.requestRecalc()
    }

    private doSetDisplay(display: DisplayOptions) {
        if (display.decimal) {
            this._decimalNumber = true
            this._numDecimalDigits = display.numDecimalDigits
        } else {
            this._decimalNumber = false
            this._radix = display.radix
        }
        this.requestRedraw({ why: "display changed" })
        this.requestRecalc()
    }

    protected override makeComponentSpecificContextMenuItems(): MenuItems {

        const s = S.Components.Display.contextMenu
        const makeItemShowAs = (desc: string, handler: () => void, isCurrent: boolean,) => {
            const icon = isCurrent ? "check" : "none"
            const action = isCurrent ? () => undefined : handler
            return MenuData.item(icon, desc, action)
        }

        const makeItemShowDisplay = (display: DisplayOptions, desc: string) => {
            return makeItemShowAs(desc, () => {
                if (this._showAsUnknown) {
                    this.doSetShowAsUnknown(false)
                }
                this.doSetDisplay(display)
            }, !this._showAsUnknown && this._decimalNumber === display.decimal && (display.decimal ? this._numDecimalDigits === display.numDecimalDigits : this._radix === display.radix))
        }

        const itemToggleReverseBits = MenuData.item(
            this._reverseBits ? "check" : "none", s.ReverseBitOrder, () => {
                this._reverseBits = !this._reverseBits
                this.requestRedraw({ why: "reverse bits changed" })
                this.requestRecalc()
            }
        )

        return [
            ["mid", MenuData.submenu("eye", s.Display, [
                makeItemShowDisplay({ decimal: false, radix: 10 }, s.DisplayDecimal),
                makeItemShowDisplay({ decimal: false, radix: -10 }, s.DisplaySignedDecimal),
                makeItemShowDisplay({ decimal: false, radix: 8 }, s.DisplayOctal),
                makeItemShowDisplay({ decimal: false, radix: 16 }, s.DisplayHexadecimal),
                MenuData.sep(),
                ...(!AllowedBitLengthsForFloatingPoint.includes(this.numBits) ? [
                    MenuData.text(s.DisplayFloatingPointOnlyAvailableFor.expand({ numBits: AllowedBitLengthsForFloatingPoint.join(", ") })),
                ] : [
                    makeItemShowDisplay({ decimal: true, numDecimalDigits: 0 }, s.DisplayFloatingPoint),
                ]),
                ...(this._decimalNumber && this._numDecimalDigits !== 0 ? [
                    makeItemShowDisplay({ decimal: true, numDecimalDigits: this._numDecimalDigits }, s.DisplayFixedPointWith.expand({ numDecimalDigits: this._numDecimalDigits })),
                ] : []),
                MenuData.item("none", s.DisplayFixedPoint, () => {
                    const resp = window.prompt(s.EnterDecimalBitsPrompt.expand({ max: this.numBits }), String(Math.max(1, this._numDecimalDigits)))
                    if (resp === null || resp.trim() === "") {
                        return
                    }
                    const n = Number(resp)
                    if (!Number.isInteger(n) || n < 1 || n > this.numBits) {
                        window.alert(s.InvalidNumberOfDecimalBits)
                        return
                    }
                    if (this._showAsUnknown) {
                        this.doSetShowAsUnknown(false)
                    }
                    this.doSetDisplay({ decimal: true, numDecimalDigits: n })
                }),
                MenuData.sep(),
                makeItemShowAs(s.DisplayAsUnknown, () => this.doSetShowAsUnknown(!this._showAsUnknown), this._showAsUnknown),
            ])],
            ["mid", MenuData.sep()],
            this.makeChangeParamsContextMenuItem("inputs", S.Components.Generic.contextMenu.ParamNumBits, this.numBits, "bits"),
            ["mid", itemToggleReverseBits],
            ["mid", MenuData.sep()],
            ["mid", this.makeSetNameContextMenuItem(this._name, this.doSetName.bind(this))],
        ]
    }

    public override keyDown(e: KeyboardEvent): void {
        if (e.key === "Enter" && !e.altKey) {
            this.runSetNameDialog(this._name, this.doSetName.bind(this))
        } else {
            super.keyDown(e)
        }
    }

}
DisplayDef.impl = Display

function repeatString(s: string, n: number) {
    let result = ""
    for (let i = 0; i < n; i++) {
        result += s
    }
    return result
}

function insertSpaces(binaryStringRep: string, radix: number): [boolean, string] {
    let n = -1
    if (radix === 16) {
        n = 4
    } else if (radix === 8) {
        n = 3
    }
    if (n < 0) {
        return [false, binaryStringRep]
    }
    const re = new RegExp(`(.{${n}})`, "g")
    const spaced = reverseString(reverseString(binaryStringRep).replace(re, "$1 "))
    return [true, spaced]
}

function reverseString(str: string) {
    return str.split("").reverse().join("")
}

function parseFloat16(bits: number): number {
    const sign = (bits & 0x8000) === 0 ? 1 : -1
    const exponent = (bits >> 10) & 0x1f
    const fraction = bits & 0x03ff

    if (exponent === 0) {
        // Zero or subnormal number
        return sign * Math.pow(2, -14) * (fraction / 1024)
    }

    if (exponent === 0x1f) {
        // Infinity or NaN
        return fraction === 0
            ? sign * Infinity
            : NaN
    }

    // Normal number
    return sign * Math.pow(2, exponent - 15) *
        (1 + fraction / 1024)
}

function parseFloat32(bits: number): number {
    const sign = (bits >>> 31) ? -1 : 1
    const exponent = (bits >>> 23) & 0xff
    const fraction = bits & 0x7fffff

    if (exponent === 0) {
        // Zero or subnormal
        return sign * fraction * Math.pow(2, -149)
    }

    if (exponent === 0xff) {
        // Infinity or NaN
        return fraction === 0 ? sign * Infinity : NaN
    }

    // Normal
    return sign * (1 + fraction / 0x800000) *
        Math.pow(2, exponent - 127)
}

function fontSizeFillingWidth(availableWidth: number, text: string, maxSize: number, g: GraphicsRendering): number {
    g.font = `${maxSize}px sans-serif`
    const size = Math.floor(Math.min(maxSize, availableWidth / Math.max(g.measureText(text).width, 1) * maxSize))
    return size
}

