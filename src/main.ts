import { appContext, files, storage } from 'rapp'
import { Assistant } from './assistant.ts'
import { Display } from './display.ts'
import { createVoice } from './voice/index.ts'
import { PairingStore } from './orca/pairing-store.ts'
import { createPort } from './orca/index.ts'
import { glassesScene } from './scenes/index.ts'
import { phoneScene } from './scenes/phone.ts'

const settingsKey = 'amox.preferences.v1'

export async function main(_args: string[]) {
  const saved = await storage.get(settingsKey).catch(() => null)
  const pairs = new PairingStore(storage, files.promises)
  const assistant = new Assistant(createVoice(), () => createPort(pairs), saved, settings =>
    storage.set(settingsKey, { ...settings }))
  const display = new Display(
    failed => appContext.runScene(glassesScene(assistant, failed), { on: 'glasses' }),
    () => appContext.isSceneVisible('glasses'),
    visible => assistant.glassesVisible(visible))
  const unsubscribe = appContext.onSceneVisibilityChanged(({target, visible}) => {
    if (target === 'glasses') display.visibility(visible)
  })
  assistant.start()
  // Start the controls first, without making glasses startup depend on phone success.
  const [phone, hud] = await Promise.allSettled([
    appContext.runScene(phoneScene(assistant, display), { on: 'phone' }),
    display.open()
  ])
  if (phone.status === 'rejected' && (hud.status === 'rejected' || !hud.value)) {
    unsubscribe()
    assistant.dispose()
    throw phone.reason
  }
}
