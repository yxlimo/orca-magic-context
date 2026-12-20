// Renders the real panel for real: the shipping `panel.mjs` is executed against a stand-in for
// Orca's `orca` module. The stand-in implements the panel contract (atoms, `plugin`, `ui`, and the
// components the panel uses) and turns the component tree it returns into text, so a test can read
// what the panel would put on screen. This is how the panel's output is verified without the desktop
// app: the code under test is the file Orca loads, with nothing compiled in between — which is also
// why the panel is plain ESM (a plugin gets no bundler, so a bare package import would be refused
// when Orca runs the plugin's own tests).

import { mkdtempSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The panel Orca loads, and what the tests execute. */
const PANEL_PATH = new URL('./panel.mjs', import.meta.url)

/** The stand-in module every `import … from 'orca'` in the panel resolves to, per mount. */
let shimForOrca = null
let hooksRegistered = false
let mounts = 0

/**
 * Maps the bare `orca` specifier to the stand-in. Registered once; the answer follows
 * `shimForOrca`, so each mount still gets its own instance. `node:` builtins and relative files are
 * untouched — they resolve exactly as they do under Orca.
 */
function registerOrcaShim() {
  if (hooksRegistered) {
    return
  }
  hooksRegistered = true
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'orca') {
        return { url: pathToFileURL(shimForOrca).href, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    }
  })
}

/** The `orca` module as the panel sees it: a store, a request/on channel, and the components. */
const SHIM = `
const byName = new Map()
export const atom = (name) => ({ name })
export const read = (a) => (byName.has(a.name) ? byName.get(a.name) : null)
export const set = (a, value) => {
  byName.set(a.name, value)
}
export const mount = (initial) => {
  for (const [key, value] of Object.entries(initial)) byName.set(key, value)
}

let requestHandler = null
export const setRequestHandler = (fn) => {
  requestHandler = fn
}
export const plugin = {
  request: async (name, input) => {
    if (requestHandler === null) throw new Error('no request handler')
    requests.push({ name, input })
    return requestHandler(name, input)
  },
  on: (event, handler) => {
    if (!eventHandlers.has(event)) eventHandlers.set(event, new Set())
    eventHandlers.get(event).add(handler)
    return { dispose() {} }
  }
}

/** Event handlers the panel registered with \`on\`, and every request it made, in order. */
const eventHandlers = new Map()
export const requests = []
export const on = (event, handler) => {
  if (!eventHandlers.has(event)) eventHandlers.set(event, new Set())
  eventHandlers.get(event).add(handler)
  return { dispose() {} }
}
export const emit = async (event, payload) => {
  for (const handler of eventHandlers.get(event) ?? []) {
    await handler(payload)
  }
}
export const handlerCount = (event) => (eventHandlers.get(event) ?? new Set()).size
export const ui = { has: () => true }

const node = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
export const h = (type, props, ...children) =>
  typeof type === 'function' ? type({ ...(props ?? {}), children }) : node(type, props, ...children)
export const Fragment = (props) => node('Fragment', {}, ...(props.children ?? []))

export const Text = (props) => node('Text', props, ...(props.children ?? []))
export const Heading = (props) => node('Heading', props, ...(props.children ?? []))
export const Badge = (props) => node('Badge', props, ...(props.children ?? []))
export const Progress = (props) => node('Progress', props)
export const Separator = (props) => node('Separator', props)
export const Spinner = (props) => node('Spinner', props)
export const EmptyState = (props) => node('EmptyState', props)
export const Card = (props) => node('Card', props, ...(props.children ?? []))
export const Button = (props) => node('Button', props, ...(props.children ?? []))
export const IconButton = (props) => node('IconButton', props)
export const Stack = (props) => node('Stack', props, ...(props.children ?? []))
export const Row = (props) => node('Row', props, ...(props.children ?? []))
export const List = (props) => node('List', props, ...(props.children ?? []))
export const ListItem = (props) => node('ListItem', props, ...(props.children ?? []))
`

/**
 * The panel's tree as text. Layout is approximated the way a terminal would: a Stack is one line per
 * child, a Row is one line, and a leaf prints its own text.
 */
function renderNode(node, depth, out) {
  if (node === null || node === undefined || node === false || node === true) {
    return
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      renderNode(child, depth, out)
    }
    return
  }
  if (typeof node === 'string' || typeof node === 'number') {
    const text = String(node).trim()
    if (text !== '') {
      out.push(`${'  '.repeat(depth)}${text}`)
    }
    return
  }
  const { type, props, children } = node
  switch (type) {
    case 'Text': {
      // Text is inline: `{a} ({b})` is one line, not one line per fragment.
      const parts = []
      for (const child of children.flat(Infinity)) {
        if (child === null || child === undefined || child === false || child === true) {
          continue
        }
        if (typeof child === 'object') {
          const inner = []
          renderNode(child, 0, inner)
          parts.push(inner.join(' '))
        } else {
          parts.push(String(child))
        }
      }
      const line = parts.join('').trim()
      if (line !== '') {
        out.push(`${'  '.repeat(depth)}${line}`)
      }
      return
    }
    case 'Badge':
      renderNode(children, depth, out)
      out[out.length - 1] = `${out[out.length - 1] ?? ''} [badge:${props.tone ?? 'neutral'}]`
      return
    case 'Heading':
      renderNode(`# ${children.flat(Infinity).join('')}`, depth, out)
      return
    case 'Progress':
      out.push(`${'  '.repeat(depth)}[progress] ${props.label ?? ''} ${props.value}%`)
      return
    case 'Separator':
      out.push(`${'  '.repeat(depth)}${'-'.repeat(40)}`)
      return
    case 'Spinner':
      out.push(`${'  '.repeat(depth)}[spinner] ${props.label ?? ''}`)
      return
    case 'Collapsible': {
      const open = collapsibleOpen(props)
      const detail = typeof props.description === 'string' && props.description !== '' ? ` — ${props.description}` : ''
      out.push(`${'  '.repeat(depth)}${open ? '[fold]' : '[fold:closed]'} ${props.title ?? ''}${detail}`)
      if (open) {
        for (const child of children) {
          renderNode(child, depth + 1, out)
        }
      }
      return
    }
    case 'EmptyState':
      out.push(`${'  '.repeat(depth)}[empty] ${props.title}: ${props.description ?? ''}`)
      return
    case 'IconButton':
      out.push(`${'  '.repeat(depth)}[icon:${props.icon}] ${props.label ?? ''}`)
      return
    case 'Button':
      out.push(`${'  '.repeat(depth)}[button:${props.icon ?? ''}] ${children.flat(Infinity).join('')}`)
      return
    case 'Card':
      out.push(`${'  '.repeat(depth)}[card] ${props.title ?? ''}${props.description ? ` — ${props.description}` : ''}`)
      for (const child of children) {
        renderNode(child, depth + 1, out)
      }
      return
    case 'Row': {
      const line = []
      for (const child of children) {
        const inner = []
        renderNode(child, 0, inner)
        line.push(...inner.map((part) => part.trim()))
      }
      const joined = line.filter((part) => part !== '').join('  ')
      if (joined !== '') {
        out.push(`${'  '.repeat(depth)}${joined}`)
      }
      return
    }
    case 'List':
      for (const child of children) {
        renderNode(child, depth, out)
      }
      return
    case 'ListItem': {
      // `current` is Orca's marker for the selected row; the text keeps it so a test can tell which
      // session the panel thinks it is showing, and `onPress` stays in the tree for `press()`.
      const marker = props.current === true ? '[current] ' : ''
      const line = `${marker}${props.title ?? ''}`
      const detail = typeof props.description === 'string' ? ` — ${props.description}` : ''
      out.push(`${'  '.repeat(depth)}[item] ${line}${detail}`)
      return
    }
    case 'Stack':
      for (const child of children) {
        renderNode(child, depth, out)
      }
      return
    case 'Fragment':
      for (const child of children) {
        renderNode(child, depth, out)
      }
      return
    default:
      for (const child of children) {
        renderNode(child, depth, out)
      }
  }
}

/** The first `ListItem` with this title, anywhere in the tree; null when there is none. */
function findItem(tree, title) {
  if (tree === null || tree === undefined || typeof tree !== 'object') {
    return null
  }
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const found = findItem(child, title)
      if (found !== null) {
        return found
      }
    }
    return null
  }
  if (tree.type === 'ListItem' && tree.props?.title === title) {
    return tree
  }
  return findItem(tree.children ?? [], title)
}
/** A Collapsible's state, the way Orca's own control resolves `open` and `defaultOpen`. */
function collapsibleOpen(props) {
  if (typeof props?.open === 'boolean') return props.open
  return props?.defaultOpen === true
}

/** Text content of a node's descendants, flattened. */
function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (node === null || node === undefined || typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children ?? [])
}

/** First node matching `pick` that a person could actually see; closed Collapsible children are skipped. */
function findVisible(node, pick) {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findVisible(child, pick)
      if (found !== null) return found
    }
    return null
  }
  if (pick(node)) return node
  if (node.type === 'Collapsible' && !collapsibleOpen(node.props)) return null
  return findVisible(node.children ?? [], pick)
}

function findCollapsible(tree, title) {
  return findVisible(tree, (node) => node.type === 'Collapsible' && node.props?.title === title)
}

function findButton(tree, label) {
  return findVisible(tree, (node) => node.type === 'Button' && textOf(node.children).trim() === label)
}


/** Turns whatever the panel's component returned into the lines a person would read. */
export function renderToText(tree) {
  const out = []
  renderNode(tree, 0, out)
  return out.join('\n')
}

/**
 * Runs the shipping panel with its `setup`, so a test can drive the events Orca delivers:
 * `emit('agent.status.changed', payload)` then `requests` shows what the panel asked for.
 *
 * `requestHandler` answers `plugin.request`; it defaults to refusing, which is the loading state.
 *
 * The panel is loaded as it ships — `panel.mjs`, plain ESM — with `orca` resolved to the stand-in
 * below. No transpiler: a plugin loads without a bundler, so the file Orca runs is already runnable
 * by Node, and the test executes that same file rather than a compiled copy of it.
 */
export async function mountPanel({ initial = {}, requestHandler = null, setup = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-panel-'))
  // A fresh stand-in per mount: its atoms store and its request log are per module instance.
  shimForOrca = join(dir, 'orca-shim.mjs')
  writeFileSync(shimForOrca, SHIM)
  registerOrcaShim()
  const shim = await import(pathToFileURL(shimForOrca).href)
  // A cache-busting query gives each mount its own panel module, so one test's atoms and
  // subscriptions never reach the next.
  mounts += 1
  const panel = await import(`${PANEL_PATH.href}?mount=${mounts}`)
  shim.setRequestHandler(requestHandler)
  // Atoms are keyed by object identity, and the panel creates them at import time; priming by value
  // has to go through the shim so it writes the same store the panel reads.
  for (const [key, value] of Object.entries(initial)) {
    shim.mount({ [key]: value })
  }
  const subscriptions = []
  if (setup && typeof panel.setup === 'function') {
    panel.setup({ subscriptions, signal: new AbortController().signal })
  }
  return {
    render: () => renderToText(panel.default()),
    /** The component tree itself, for tests that need a control rather than the text it draws. */
    tree: () => panel.default(),
    /**
     * Presses the `ListItem` whose title is `title`, the way a person would click it. A missing row
     * throws instead of doing nothing: a selector that stopped rendering must fail the test that
     * relies on it.
     */
    press: (title) => {
      const found = findItem(panel.default(), title)
      if (found === null) {
        throw new Error(`no session row titled ${JSON.stringify(title)} in the panel`)
      }
      return found.props.onPress()
    },
    /**
     * Toggles the Collapsible with this title the way a click does: calls its `onChange` with the
     * opposite of its current `open`. A missing fold throws so a test cannot silently pass.
     */
    pressFold: (title) => {
      const found = findCollapsible(panel.default(), title)
      if (found === null) {
        throw new Error(`no Collapsible titled ${JSON.stringify(title)} in the panel`)
      }
      if (typeof found.props.onChange !== 'function') {
        throw new Error(`Collapsible ${JSON.stringify(title)} has no onChange handler`)
      }
      return found.props.onChange(!collapsibleOpen(found.props))
    },
    /** Presses a visible Button by its label (skips buttons inside closed folds). */
    pressButton: (label) => {
      const found = findButton(panel.default(), label)
      if (found === null) {
        throw new Error(`no visible Button labelled ${JSON.stringify(label)} in the panel`)
      }
      return found.props.onPress()
    },
    emit: shim.emit,
    requests: shim.requests,
    subscriptions,
    /** Resolves after the microtask queue drains, so an awaited `load` has landed. */
    settle: async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve()
    }
  }
}

/**
 * Runs the shipping panel, primed with `initial` atom values, and returns its text.
 * A one-shot convenience over `mountPanel`: no events are fired and no timers are waited for.
 */
export async function renderPanel({ initial = {}, requestHandler = null } = {}) {
  const mounted = await mountPanel({ initial, requestHandler, setup: false })
  return mounted.render()
}
