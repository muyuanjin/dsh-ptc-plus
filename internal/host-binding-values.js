// A live preset can keep its tool SDK loaded while DSH replaces the session bridge.
// Decode binding values in the bridge's generation, independent of that retained SDK.
import { loadCandidate } from './host-package.js'

const ptcRuntime = await loadCandidate('@deepseek-ai/dsh-ptc-runtime')
const inspectableValue = ptcRuntime?.PtcInspectableValue
const ImageValue = ptcRuntime?.PtcImage

/** Keep attachment authority separate from the transferable metadata graph. */
export function projectHostImage(value, index, images) {
  if (typeof ImageValue !== 'function' || !(value instanceof ImageValue)) return
  const { path, attachment } = value
  const { attachmentId, width, height } = attachment
  const bytes = Buffer.byteLength(JSON.stringify({ type: 'image', attachment }))
  images.push({ index, attachment, bytes })
  return { path, attachmentId, width, height }
}

export function hostBindingValue(value) {
  return typeof inspectableValue === 'function' && value instanceof inspectableValue ? value.value : value
}
