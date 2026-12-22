import { Column, KeyEvent, Row, Text, UIScene, state, type InputEvent, type Size, type UI } from 'rapp'
import { sameTarget, type AssistantUI, type ViewState } from '../contracts.ts'
import { actions, command, move, Reader, textPage } from './reader.ts'

const green = 0x44ff66
const black = 0x000000

// Keep the first frame entirely native. No canvas/transform/font measurement
// callbacks are needed on the BLE display, even as the transcript changes.
export function glassesScene(ui: AssistantUI, failed: () => void) {
  return class GlassesScene extends UIScene {
    private reader = new Reader()
    private focus = -1
    private previous?: Readonly<ViewState>
    private width = state(540)
    private height = state(220)
    private inner = state(508)
    private titleWidth = state(382)
    private bodyHeight = state(176)
    private font = state(16)
    private count = state(7)
    private title = state('小莫助手')
    private mic = state('已关麦')
    private body = state('请在手机配对')

    protected override onCreate() {
      super.onCreate()
      this.setFocusWrapEnabled(false)
      this.container.registerSceneCleanup(ui.subscribe(s => {
        const old = this.previous
        if ((s.target ? !sameTarget(old?.target, s.target) : !!old?.target) || (s.draft && !old?.draft) ||
            (s.outgoing?.delivery === 'sending' && old?.outgoing !== s.outgoing)) this.reader = new Reader()
        if (old && (actions(old)[0] !== actions(s)[0] || old.connection !== s.connection)) this.focus = -1
        this.previous = s
        this.refresh()
      }))
      this.container.registerSceneCleanup(failed)
    }
    protected override onError() { failed() }
    protected override onResize({width, height}: Size) {
      if (!(width > 190 && height > 80)) return
      this.width.set(width)
      this.height.set(height)
      this.inner.set(width - 32)
      this.titleWidth.set(width - 158)
      this.bodyHeight.set(height - 44)
      this.refresh()
    }
    private refresh(step = 0) {
      const page = textPage(this.reader, ui.read(), this.inner.get(), this.bodyHeight.get(), this.focus, step)
      this.title.set(page.title)
      this.mic.set(page.mic)
      this.count.set(page.count)
      this.font.set(page.font)
      this.body.set(page.body)
    }
    private input(step: number) {
      const menu = actions(ui.read())
      if (step) {
        if (this.focus < 0) { this.refresh(step); return }
        this.focus = move(this.focus, step, menu.length)
      } else if (this.focus < 0) {
        this.focus = 0
      } else {
        const item = menu[this.focus]
        this.focus = -1
        if (item === '开麦' || item === '关麦') ui.toggleMic()
        if (item === '重试') ui.retry()
        if (item === '回到最新') this.reader.latest()
      }
      this.refresh()
    }
    protected override onInputEvent(event: InputEvent) {
      if (!(event instanceof KeyEvent)) return
      const step = command(event.key, event.code, event.repeat)
      if (step !== undefined) this.input(step)
    }
    protected override buildContent(): UI {
      return Column({}, [
        Row({align:'center'}, [
          Text({str:this.title, maxLines:1}).style({width:this.titleWidth, height:28, textColor:green, fontSize:18}),
          Text({str:this.mic, maxLines:1, align:'end'}).style({width:126, height:28, textColor:green, fontSize:18})
        ]).style({width:this.inner, height:28}),
        Text({str:this.body, maxLines:this.count, gravity:'topStart'})
          .style({width:this.inner, height:this.bodyHeight, fontSize:this.font, textColor:green})
      ]).style({width:this.width, height:this.height, padding:{left:16,right:16,top:8,bottom:8},
        focusable:false, backgroundColor:black}).onClick(() => this.input(0))
    }
  }
}
