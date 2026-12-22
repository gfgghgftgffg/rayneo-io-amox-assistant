import { speechRecognition } from 'rapp'
import type { VoiceSource } from '../contracts.ts'
import { recognitionVoice } from './recognition.ts'

export function createVoice(): VoiceSource {
  return recognitionVoice(speechRecognition)
}
