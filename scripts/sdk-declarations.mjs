/** Read the first line of each parameter type in the two published SDK formats.
 * Restrict discovery to declaration blocks so examples and nested fields stay out. */
export function sdkDeclarations(text) {
  const members = new Map()
  for (const [, block] of text.matchAll(/^```ts\n([\s\S]*?)^```/gm)) {
    const signature = /^tools(?:\.([\w$]+)|\[("(?:[^"\\]|\\.)*")\]): \(args: (.*)/.exec(block)
    if (signature && block.includes(') => Promise<')) {
      members.set(signature[1] ?? JSON.parse(signature[2]), signature[3])
    }
    const args = /^interface ToolArgsMap \{\n([\s\S]*?)^}/m.exec(block)?.[1]
    if (!args) continue
    for (const [, bare, quoted, type] of args.matchAll(/^  (?:([\w$]+)|("(?:[^"\\]|\\.)*")): (.+)$/gm)) {
      members.set(bare ?? JSON.parse(quoted), type)
    }
  }
  return members
}

export function sdkMembers(text) {
  return new Set(sdkDeclarations(text).keys())
}

export function hasToolsSdk(text, declarations = sdkDeclarations(text)) {
  return /declare const tools:/.test(text) || declarations.size > 0
}
