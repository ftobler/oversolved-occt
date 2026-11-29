// Describe what the linked module binds, as dist/bound.json: the consumer's
// contract. Oversolved checks the OCCT symbols its kernel uses against this
// file in a plain unit test, so a capability the release lacks fails by name
// there instead of as "is not a constructor" in a WASM suite.
//
// The class and member lists are read from the instantiated module, so they
// cover the generated bindings and the hand-written blocks (manual.cpp, the
// Oversolved* helpers) alike and cannot drift from the binary. The generator's
// own record (tmp/build/bindgen.json) is cross-checked against it and supplies
// what the module cannot say: the skipped members with their reasons and the
// unbound types ranked by how many members need them.
//
// Usage:
//   node scripts/bound.mjs write <dist dir> <bindgen.json>   # write <dist>/bound.json
//   node scripts/bound.mjs check <dist dir>                  # bound.json matches the module

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const COMMENT =
  'What this occt.js registers, read from the instantiated module by scripts/bound.mjs. ' +
  'classes: JS name -> its own static and prototype members (inherited ones are on the base); ' +
  'source is generated (bindgen.py from classes.txt) or manual (manual.cpp, the Oversolved* helpers). ' +
  'enums: JS name -> value names. skipped and unbound_ranked come from bindgen.py: ' +
  'list an unbound type in bindings/classes.txt to bind the members that need it.'

// Own properties every function carries, plus embind's own bookkeeping
// (`argCount` on every registered type, `values` on an enum); not bound members.
const FUNCTION_OWN = new Set(['length', 'name', 'prototype', 'arguments', 'caller', 'argCount'])

/**
 * The registered surface of an instantiated module. An embind enum is a
 * function whose own properties are value objects carrying a numeric `value`
 * (plus `values`). An embind class is a function whose prototype carries the
 * ClassHandle `delete`, which a free `function(...)` registration lacks, so a
 * hand-written free function is never listed as a class. Enums have no
 * `delete`, so they are recognised first.
 */
export function registeredSurface(oc) {
  const classes = {}
  const enums = {}
  for (const name of Object.keys(oc).sort()) {
    const cls = oc[name]
    if (typeof cls !== 'function' || !cls.prototype) continue
    const own = Object.getOwnPropertyNames(cls).filter((k) => !FUNCTION_OWN.has(k))
    const values = own.filter((k) => cls[k] !== null && typeof cls[k] === 'object'
      && typeof cls[k].value === 'number')
    if (values.length > 0 && own.every((k) => values.includes(k) || k === 'values')) {
      enums[name] = values.sort((a, b) => cls[a].value - cls[b].value || a.localeCompare(b))
      continue
    }
    if (typeof cls.prototype.delete !== 'function') continue
    const statics = own.filter((k) => typeof cls[k] === 'function')
    const methods = Object.getOwnPropertyNames(cls.prototype)
      .filter((k) => k !== 'constructor' && typeof cls.prototype[k] === 'function')
    classes[name] = [...new Set([...statics, ...methods])].sort()
  }
  return { classes, enums }
}

/**
 * Merge the module's surface with the generator's record. Every class and
 * member the generator says it emitted must be registered; a registered class
 * the generator does not know is hand-written. Returns the bound.json object,
 * or throws naming every disagreement.
 */
export function boundDocument(surface, bindgen) {
  const problems = []
  for (const [name, members] of Object.entries(bindgen.classes)) {
    const registered = surface.classes[name]
    if (!registered) {
      problems.push(`bindgen.py emitted ${name}, the module does not register it`)
      continue
    }
    for (const member of members) {
      if (!registered.includes(member)) problems.push(`bindgen.py emitted ${name}.${member}, the module lacks it`)
    }
  }
  for (const name of Object.keys(bindgen.enums)) {
    if (!surface.enums[name]) problems.push(`bindgen.py emitted enum ${name}, the module does not register it`)
  }
  if (problems.length > 0) throw new Error(`bound.json would lie:\n  ${problems.join('\n  ')}`)
  return {
    _comment: COMMENT,
    classes: Object.fromEntries(Object.entries(surface.classes).map(([name, members]) => [
      name, { source: name in bindgen.classes ? 'generated' : 'manual', members },
    ])),
    enums: surface.enums,
    skipped: bindgen.skipped,
    unbound_ranked: bindgen.unbound_ranked,
  }
}

/** The problems with a written bound.json against the module; empty means they agree. */
export function checkBound(surface, bound) {
  const problems = []
  const names = (o) => Object.keys(o).sort()
  for (const name of names(surface.classes)) {
    const listed = bound.classes[name]
    if (!listed) problems.push(`registered but not listed: ${name}`)
    else if (JSON.stringify(listed.members) !== JSON.stringify(surface.classes[name])) {
      problems.push(`members of ${name} differ from the module`)
    }
  }
  for (const name of names(bound.classes)) {
    if (!surface.classes[name]) problems.push(`listed but not registered: ${name}`)
  }
  if (JSON.stringify(names(bound.enums)) !== JSON.stringify(names(surface.enums))) {
    problems.push('enum list differs from the module')
  }
  // A skipped member must really be absent, or the consumer would be told to
  // bump for something it already has.
  for (const { member } of bound.skipped) {
    const [cls, key] = member.split('::')
    if (key && bound.classes[cls]?.members.includes(key)) problems.push(`listed as skipped but bound: ${member}`)
  }
  return problems
}

async function instantiate(dist) {
  const { default: occt } = await import(pathToFileURL(path.join(dist, 'occt.js')).href)
  return occt()
}

async function main() {
  const [command, distArg, bindgenArg] = process.argv.slice(2)
  const dist = path.resolve(distArg ?? 'tmp/dist')
  if (command === 'write' && bindgenArg) {
    const surface = registeredSurface(await instantiate(dist))
    const doc = boundDocument(surface, JSON.parse(readFileSync(bindgenArg, 'utf8')))
    writeFileSync(path.join(dist, 'bound.json'), `${JSON.stringify(doc, null, 1)}\n`)
    const manual = Object.values(doc.classes).filter((c) => c.source === 'manual').length
    console.log(`bound.json: ${Object.keys(doc.classes).length} classes (${manual} manual), `
      + `${Object.keys(doc.enums).length} enums, ${doc.skipped.length} skipped members`)
    return
  }
  if (command === 'check') {
    const surface = registeredSurface(await instantiate(dist))
    const problems = checkBound(surface, JSON.parse(readFileSync(path.join(dist, 'bound.json'), 'utf8')))
    if (problems.length > 0) {
      console.error(`bound.json disagrees with the module:\n  ${problems.join('\n  ')}`)
      process.exit(1)
    }
    console.log('bound.json: agrees with the module')
    return
  }
  console.error('usage: node scripts/bound.mjs write <dist> <bindgen.json> | check <dist>')
  process.exit(2)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  })
}
