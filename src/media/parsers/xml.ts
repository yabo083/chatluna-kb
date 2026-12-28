/**
 * Safe, XXE-free streaming XML helpers backed by `saxes`.
 *
 * `saxes` never resolves external entities or DTDs. Node count and nesting depth
 * are explicitly enforced across every XML entrypoint so adversarial XML cannot
 * exhaust memory or stack.
 */
import { SaxesParser } from 'saxes'
import type { SaxesTagPlain } from 'saxes'
import { SecurityError } from '../../infra/security.ts'

export const MAX_XML_NODES = 250_000
export const MAX_XML_DEPTH = 256

export interface XmlNode {
  name: string
  attrs: Map<string, string>
  children: Array<XmlNode | string>
}

export interface BoundedSaxesHandlers {
  onOpenTag?(tag: SaxesTagPlain): void
  onCloseTag?(tag: SaxesTagPlain): void
  onText?(text: string): void
  onCdata?(text: string): void
  onError?(error: Error): void
}

export interface BoundedSaxesOptions {
  /** When true, return `false` on any XML syntax or limit error instead of throwing. */
  strict?: boolean
  /**
   * Behavior when node count or depth exceeds bounds:
   * - `'throw'` (default): throw `SecurityError('XML_TOO_DEEP')` (or return `false` when `strict`).
   * - `'stop'`: abort `saxes` immediately and preserve already-emitted streaming output.
   */
  onLimit?: 'throw' | 'stop'
}

class XmlLimitStop extends Error {
  constructor() {
    super('XML safety limit reached')
  }
}

/** Run `saxes` with enforced node count and nesting depth bounds. */
export function runBoundedSaxes(
  xml: string,
  handlers: BoundedSaxesHandlers,
  options: BoundedSaxesOptions = {}
): boolean {
  const strict = options.strict === true
  const onLimit = options.onLimit ?? 'throw'
  const parser = new SaxesParser({ xmlns: false })
  let nodeCount = 0
  let depth = 0
  let syntaxError = false

  parser.on('error', (err: Error) => {
    syntaxError = true
    handlers.onError?.(err)
  })

  parser.on('opentag', (tag: SaxesTagPlain) => {
    if (strict && syntaxError) return
    nodeCount += 1
    depth += 1
    if (nodeCount > MAX_XML_NODES || depth > MAX_XML_DEPTH) {
      if (onLimit === 'stop') throw new XmlLimitStop()
      throw new SecurityError(
        'XML_TOO_DEEP',
        `XML exceeded safety limits (nodes=${nodeCount}, depth=${depth})`
      )
    }
    handlers.onOpenTag?.(tag)
  })

  parser.on('closetag', (tag: SaxesTagPlain) => {
    if (depth > 0) depth -= 1
    if (strict && syntaxError) return
    handlers.onCloseTag?.(tag)
  })

  parser.on('text', (text: string) => {
    if (strict && syntaxError) return
    handlers.onText?.(text)
  })

  parser.on('cdata', (text: string) => {
    if (strict && syntaxError) return
    handlers.onCdata?.(text)
  })

  try {
    parser.write(xml)
    parser.close()
  } catch (error) {
    if (error instanceof XmlLimitStop) return !strict
    if (error instanceof SecurityError) {
      if (strict) return false
      throw error
    }
    if (strict) return false
  }
  return !(strict && syntaxError)
}

export function localName(raw: string): string {
  const trimmed = raw.trim()
  const colon = trimmed.indexOf(':')
  return (colon === -1 ? trimmed : trimmed.slice(colon + 1)).toLowerCase()
}

export function nodeAttr(node: XmlNode, name: string): string {
  return node.attrs.get(name.toLowerCase()) ?? ''
}

export function findNode(root: XmlNode, name: string): XmlNode | undefined {
  const target = name.toLowerCase()
  const stack: XmlNode[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()
    if (node === undefined) continue
    if (node.name === target) return node
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      const child = node.children[i]
      if (child !== undefined && typeof child !== 'string') stack.push(child)
    }
  }
  return undefined
}

export function findNodes(root: XmlNode, name: string): XmlNode[] {
  const target = name.toLowerCase()
  const out: XmlNode[] = []
  const stack: XmlNode[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()
    if (node === undefined) continue
    if (node.name === target) out.push(node)
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      const child = node.children[i]
      if (child !== undefined && typeof child !== 'string') stack.push(child)
    }
  }
  return out
}

export interface ParseXmlOptions {
  /** When true (e.g. EPUB encryption.xml), return undefined on any XML syntax or limit error. */
  strict?: boolean
}

/** Parse XML into a lightweight namespace-agnostic tree using bounded `saxes`. */
export function parseXml(xml: string, options: ParseXmlOptions = {}): XmlNode | undefined {
  const stack: XmlNode[] = []
  let root: XmlNode | undefined

  const ok = runBoundedSaxes(
    xml,
    {
      onOpenTag(tag) {
        const attrs = new Map<string, string>()
        for (const [key, value] of Object.entries(tag.attributes)) {
          const normalized = localName(key)
          if (normalized !== '' && !attrs.has(normalized)) attrs.set(normalized, value)
        }
        const node: XmlNode = { name: localName(tag.name), attrs, children: [] }
        const parent = stack[stack.length - 1]
        if (parent !== undefined) parent.children.push(node)
        else if (root === undefined) root = node
        stack.push(node)
      },
      onText(text) {
        if (text === '') return
        const parent = stack[stack.length - 1]
        if (parent !== undefined) parent.children.push(text)
      },
      onCdata(text) {
        if (text === '') return
        const parent = stack[stack.length - 1]
        if (parent !== undefined) parent.children.push(text)
      },
      onCloseTag() {
        if (stack.length > 0) stack.pop()
      }
    },
    options
  )

  if (!ok) return undefined
  return root
}

/** Extract text of matching local tag names via bounded streaming `saxes` in O(N) memory. */
export function extractXmlTags(xml: string, tags: readonly string[]): string {
  const wanted = new Set(tags.map((tag) => localName(tag)))
  const out: string[] = []
  const activeStack: Array<{ name: string; buf: string[] }> = []

  const appendText = (text: string): void => {
    const top = activeStack[activeStack.length - 1]
    if (top !== undefined) top.buf.push(text)
  }

  runBoundedSaxes(xml, {
    onOpenTag(tag) {
      const name = localName(tag.name)
      if (wanted.has(name)) activeStack.push({ name, buf: [] })
    },
    onText: appendText,
    onCdata: appendText,
    onCloseTag(tag) {
      const name = localName(tag.name)
      const top = activeStack[activeStack.length - 1]
      if (top !== undefined && top.name === name) {
        activeStack.pop()
        const text = top.buf.join('').trim()
        if (text !== '') out.push(text)
      }
    }
  })

  return out.join('\n')
}
