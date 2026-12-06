import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { generate, parse, walk } from 'css-tree'
import { emptyDocument } from '../../packages/content-contracts/src/cms.ts'
import { nativeBackend } from './cms-backend.mjs'
import { expect, test } from './fixtures.mjs'
import { harnessOrigin } from './origins.mjs'

test('canvas CSS trees survive import and startup yields return control to the browser', async ({
  page,
}) => {
  await page.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
  const result = await page.evaluate(async () => {
    const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
    const { connectCanvasStyles, parseCanvasSheet, parseCanvasCss, yieldCanvasTask } =
      await import('/modules/studio/src/nativeCanvas.ts')
    const { bindCmsRootStyles } = await import('/modules/studio/src/cmsRootStyles.ts')
    const { validateMarkup } = await import('/packages/content-contracts/src/cms-markup.ts')
    const host = globalThis.document.createElement('div')
    globalThis.document.body.append(host)
    const editor = cmsGrapes.init({
      container: host,
      storageManager: false,
      cssIcons: '',
      telemetry: false,
    })
    const releaseStyles = connectCanvasStyles(editor)
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'scheduler')
    try {
      const css =
        'html body{padding:var(--space,10px 20px);--owner:var(--x,one two);color:red!important}@media(max-width:768px){#about{width:calc(100% - 4px)}}'
      const tree = parseCanvasSheet(css)
      const bound = bindCmsRootStyles(tree, 'editor-root')
      const fromTree = parseCanvasCss(bound, editor)
      const fromText = parseCanvasCss(bindCmsRootStyles(css, 'editor-root'), editor)
      const repeated = parseCanvasCss(bound, editor)
      const nestedCss =
        '#safe{width:10px;&.twice{width:20px}&.twice{width:30px}width:40px;@media(min-width:769px){@supports(display:grid){@container(min-width:100px){&{width:56%!important}}}}& __proto__{color:red}& constructor{color:blue}}'
      validateMarkup('', nestedCss, {
        siteOrigin: globalThis.location.origin,
        storageOrigin: 'https://storage.example.test',
      })
      const nestedTree = parseCanvasSheet(nestedCss)
      const nested = parseCanvasCss(nestedTree, editor)
      const nestedRepeated = parseCanvasCss(nestedTree, editor)
      const nestedFromText = parseCanvasCss(nestedCss, editor)
      const ownStyle = nested[0].style
      const safePrototype =
        Object.getPrototypeOf(ownStyle) === null &&
        !Object.hasOwn(ownStyle, '__proto__') &&
        !Object.hasOwn(ownStyle, 'constructor') &&
        !Object.hasOwn(Object.prototype, 'width')
      const beforeFailedImport = JSON.stringify(editor.getProjectData())
      const rejectedLoss = []
      for (const unsupported of [
        'p:--unsupported-cms-selector{width:12px}',
        '#safe{@layer{width:20px}}',
        '#safe{:where(&){width:20px}}',
      ]) {
        try {
          parseCanvasCss(unsupported, editor)
          rejectedLoss.push(false)
        } catch {
          rejectedLoss.push(true)
        }
      }
      // The canvas keeps neither a cascade layer nor a selector function with alternatives.
      const refused = [
        '@layer base{#safe{width:20px}}',
        '@layer{#safe{width:20px}}',
        '@layer base,overrides;#safe{width:20px}',
        '@media(min-width:769px){@layer base{#safe{width:20px}}}',
        '#safe{@layer{&{width:20px}}}',
        ':is(#safe,#other){width:20px}',
        '#safe:where(.a,.b){width:20px}',
        '#safe:not(.a,.b){width:20px}',
        '#safe{&:is(.a,.b){width:20px}}',
      ].map((unkept) => {
        try {
          parseCanvasCss(unkept, editor)
          return 'imported'
        } catch (error) {
          return error.message
        }
      })
      // One alternative is no list, as in the guards a resize writes.
      const single = parseCanvasCss(
        '#safe:is(.a):not(.b){width:20px;&:where(#safe){width:30px}}',
        editor,
      ).length
      const failureUnchanged = beforeFailedImport === JSON.stringify(editor.getProjectData())
      let schedulerCalls = 0
      Object.defineProperty(globalThis, 'scheduler', {
        configurable: true,
        value: {
          yield: async () => {
            schedulerCalls++
          },
        },
      })
      await yieldCanvasTask()
      Object.defineProperty(globalThis, 'scheduler', { configurable: true, value: undefined })
      let inputRan = false
      globalThis.setTimeout(() => {
        inputRan = true
      }, 0)
      await yieldCanvasTask()
      return {
        fromTree,
        fromText,
        repeated,
        sameTree: bound === tree,
        nested,
        nestedRepeated,
        nestedFromText,
        safePrototype,
        rejectedLoss,
        refused,
        single,
        failureUnchanged,
        schedulerCalls,
        inputRan,
      }
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'scheduler', descriptor)
      else delete globalThis.scheduler
      releaseStyles()
      editor.destroy()
      host.remove()
    }
  })
  assert.equal(result.sameTree, true, 'Root binding must forward the parsed tree')
  assert.deepEqual(
    result.fromTree,
    result.fromText,
    'AST imports preserve var/calc/custom properties',
  )
  assert.deepEqual(result.repeated, result.fromTree, 'Import masking must not mutate a cached tree')
  assert.deepEqual(result.nestedRepeated, result.nested, 'Nested masking keeps the prepared tree')
  assert.deepEqual(result.nestedFromText, result.nested, 'Text and prepared-tree imports agree')
  assert.deepEqual(Object.keys(result.nested[0].style), [
    'width',
    '&.twice',
    '&.twice ',
    'width ',
    '@media (min-width:769px)',
    '& __proto__',
    '& constructor',
  ])
  assert.equal(result.nested[0].style['&.twice'].width, '20px')
  assert.equal(result.nested[0].style['&.twice '].width, '30px')
  assert.equal(result.nested[0].style['width '], '40px')
  assert.equal(
    result.nested[0].style['@media (min-width:769px)']['@supports (display:grid)'][
      '@container (min-width:100px)'
    ]['&'].width,
    '56% !important',
  )
  assert.equal(result.safePrototype, true)
  assert.deepEqual(
    result.rejectedLoss,
    [true, true, true],
    'Unsupported syntax must fail before importing models',
  )
  assert.deepEqual(
    result.refused,
    Array(9).fill('Sidans CSS innehåller syntax som inte kan bevaras. Källan har bevarats.'),
    'A cascade layer or a list of selector alternatives must fail before importing models',
  )
  assert.equal(result.single, 1, 'A selector function with one alternative imports')
  assert.equal(result.failureUnchanged, true)
  assert.equal(result.schedulerCalls, 1, 'Use scheduler.yield when available')
  assert.equal(result.inputRan, true, 'The fallback must yield a task, not only a microtask')
})

test('information-page comparison uses the editing canvas base and selected theme', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await nativeBackend(context)
  await page.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
  await page.evaluate(async () =>
    (await import('/tools/e2e/admin-harness.tsx')).mountCmsStudioHarness(),
  )
  await page
    .locator('.cms-editor-canvas[data-cms-canvas-ready="true"][aria-busy="false"]:not([inert])')
    .waitFor({ timeout: 90000 })
  await page.getByRole('button', { name: 'Jämför', exact: true }).click()
  const comparison = page.frameLocator('iframe[title="Jämförelsevy"]')
  const base = (selector) =>
    page.evaluate((selector) => {
      const doc = globalThis.document.querySelector(selector)?.contentDocument
      if (!doc) return null
      const loaded = [...doc.styleSheets].flatMap((sheet) =>
        sheet.href ? [new URL(sheet.href).pathname] : [],
      )
      return {
        scheme: doc.documentElement.style.colorScheme,
        styles: ['/tokens.css', '/info.css'].filter((path) => loaded.includes(path)),
      }
    }, selector)
  for (const [name, selector, title] of [
    ['Integritetspolicy', 'main h1', 'Integritetspolicy'],
    ['Bokningsvillkor', 'main h1', 'Bokningsvillkor'],
    ['Kontakt', '#contact-title', /^Kontakta /],
  ]) {
    await page.locator('#cms-library').getByRole('button', { name, exact: true }).click()
    await expect(comparison.locator(selector)).toHaveText(title)
    for (const mode of ['light', 'dark']) {
      await page
        .getByRole('group', { name: 'Tema', exact: true })
        .getByRole('button', { name: mode === 'light' ? 'Ljus' : 'Mörk', exact: true })
        .click()
      const expected = { scheme: mode, styles: ['/tokens.css', '/info.css'] }
      await expect.poll(() => base('.gjs-frame')).toEqual(expected)
      await expect.poll(() => base('iframe[title="Jämförelsevy"]')).toEqual(expected)
    }
  }
})

test('canvas style imports retain root selectors and declaration order', async ({ page }) => {
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.setViewportSize({ width: 1600, height: 1000 })
  await page.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
  const result = await page.evaluate(async () => {
    const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
    const { connectCanvasStyles, parseCanvasCss, parseCanvasSheet, readCanvasCss } =
      await import('/modules/studio/src/nativeCanvas.ts')
    const { validateMarkup } = await import('/packages/content-contracts/src/cms-markup.ts')
    const host = globalThis.document.createElement('div')
    globalThis.document.body.append(host)
    const editor = cmsGrapes.init({
      container: host,
      storageManager: false,
      cssIcons: '',
      telemetry: false,
      avoidInlineStyle: true,
      selectorManager: { componentFirst: true },
      components:
        '<div id="holder"><div id="card">Card</div><div id="mixed">Mixed</div><div id="nested-conditions">Conditions</div><div id="container-case">Container</div><div id="editable">Editable</div><div id="priority-order">Priority order</div><div id="margin">Margin</div><div id="animated">Animated</div><div id="prefixed">Prefixed</div></div>',
    })
    const releaseStyles = connectCanvasStyles(editor)
    await new Promise((resolve) => editor.on('load', resolve))
    const doc = editor.Canvas.getDocument()
    const view = doc.defaultView
    const css =
      '#holder{width:800px;container-type:inline-size}' +
      '@media(min-width:1000px){#mixed{width:70%}}@media(min-width:769px){#mixed{width:50%}}' +
      '@MEDIA(min-width:769px){@SUPPORTS(display:grid){#nested-conditions{width:35%}}}' +
      '@media(min-width:769px){@supports(display:cms-unsupported-layout){#nested-conditions{width:95%}}}' +
      '@media(min-width:769px){@container(min-width:700px){#container-case{width:45%}}}' +
      '@media(min-width:769px){@container(min-width:900px){#container-case{width:95%}}}' +
      '@media(min-width:1000px){#editable{width:25%;justify-self:end;@supports(display:grid){&.active{width:60%}}}}' +
      '#priority-order{width:70%;zoom:2;all:initial!important;@media(min-width:769px){&{width:80%!important;zoom:.8!important}}display:block!important;height:40px!important}' +
      '#margin{margin-left:1px;margin:2px;margin-left:3px}' +
      'html{--owner-root:present}html body{padding-left:17px}body::before{content:"owner"}' +
      '@KEYFRAMES owner-motion{from{opacity:.2}50%{opacity:.5}to{opacity:.8}}' +
      '@-webkit-keyframes owner-prefixed{0%{opacity:.1}100%{opacity:.9}}' +
      '#animated{animation:owner-motion 10s linear paused;animation-delay:-5s}' +
      '#prefixed{animation:owner-prefixed 10s linear paused;animation-delay:-5s}' +
      '#unused-owner{width:123px}'
    const policy = {
      siteOrigin: globalThis.location.origin,
      storageOrigin: 'https://storage.example.test',
    }
    validateMarkup('', css, policy)
    const tree = parseCanvasSheet(css)
    const parsed = parseCanvasCss(tree, editor)
    const snapshot = () => {
      const widths = Object.fromEntries(
        ['mixed', 'nested-conditions', 'container-case', 'editable', 'priority-order'].map((id) => [
          id,
          doc.getElementById(id).getBoundingClientRect().width,
        ]),
      )
      const margin = view.getComputedStyle(doc.getElementById('margin'))
      return {
        widths,
        margins: [margin.marginTop, margin.marginRight, margin.marginBottom, margin.marginLeft],
        root: view.getComputedStyle(doc.documentElement).getPropertyValue('--owner-root').trim(),
        bodyPadding: view.getComputedStyle(doc.body).paddingLeft,
        pseudoContent: view.getComputedStyle(doc.body, '::before').content,
        opacity: ['animated', 'prefixed'].map((id) =>
          Number(view.getComputedStyle(doc.getElementById(id)).opacity),
        ),
        frames: Object.fromEntries(
          [...doc.styleSheets].flatMap((sheet) =>
            [...sheet.cssRules].flatMap((rule) =>
              ['owner-motion', 'owner-prefixed'].includes(rule.name)
                ? [[rule.name, [...rule.cssRules].map((frame) => frame.keyText)]]
                : [],
            ),
          ),
        ),
      }
    }
    try {
      editor.Css.getAll().reset(globalThis.structuredClone(parsed))
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const before = snapshot()
      const serialized = readCanvasCss(editor)
      validateMarkup('', serialized, policy)
      const restored = parseCanvasCss(serialized, editor)
      editor.Css.getAll().reset(globalThis.structuredClone(restored))
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const after = snapshot()
      const editable = editor.Css.getAll().models.find(
        (rule) => rule.selectorsToString() === '#editable' && rule.get('atRuleType') === 'media',
      )
      editable.addStyle({ width: '32%' })
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const editedWidth = doc.getElementById('editable').getBoundingClientRect().width
      editable.addStyle({ width: '25%' })
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      // GrapesJS counts the edit from a zero-delay timer. Autosave is on here, so that count
      // then saves and clears itself from a 1 ms timer. Let both timers finish first.
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      await new Promise((resolve) => globalThis.setTimeout(resolve, 1))
      const exported = readCanvasCss(editor)
      const styleElements = editor.Css.getAll()
        .models.filter((rule) => !rule.isNested())
        .map((rule) => rule.getView().el)
      const moved = []
      const observer = new view.MutationObserver((records) => {
        for (const record of records)
          for (const node of [...record.addedNodes, ...record.removedNodes])
            if (styleElements.includes(node)) moved.push(node.nodeName)
      })
      observer.observe(doc.body, { childList: true })
      const modelBefore = JSON.stringify(editor.getProjectData())
      const historyBefore = editor.UndoManager.getStack().length
      const dirtyBefore = editor.getDirtyCount()
      editor.trigger('css:mount')
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      observer.disconnect()
      const passive = {
        moved,
        model: modelBefore === JSON.stringify(editor.getProjectData()),
        history: historyBefore === editor.UndoManager.getStack().length,
        dirty: dirtyBefore === editor.getDirtyCount(),
        export: exported === readCanvasCss(editor),
        elements: styleElements.every((element) => element.isConnected),
      }
      editor.select(editor.Components.getById('card'))
      editor.getSelectedToStyle()
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      return {
        before,
        after,
        serialized,
        passive,
        editedWidth,
        stableExport: exported === readCanvasCss(editor),
        stableTree: JSON.stringify(parseCanvasCss(tree, editor)) === JSON.stringify(parsed),
      }
    } finally {
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      releaseStyles()
      editor.destroy()
      host.remove()
    }
  })
  await test.info().attach('nested-style-roundtrip', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  })
  const expected = {
    widths: {
      mixed: 400,
      'nested-conditions': 280,
      'container-case': 360,
      editable: 200,
      'priority-order': 640,
    },
    margins: ['2px', '2px', '2px', '3px'],
    root: 'present',
    bodyPadding: '17px',
    pseudoContent: '"owner"',
    opacity: [0.5, 0.5],
    frames: {
      'owner-motion': ['0%', '50%', '100%'],
      'owner-prefixed': ['0%', '100%'],
    },
  }
  assert.deepEqual(result.before, expected)
  assert.deepEqual(result.after, expected)
  assert.equal(result.stableExport, true, 'Selecting an empty style target must not change export')
  assert.equal(result.stableTree, true)
  assert.equal(result.editedWidth, 256, 'Ordinary media rules retain their editing model')
  assert.deepEqual(result.passive, {
    moved: [],
    model: true,
    history: true,
    dirty: true,
    export: true,
    elements: true,
  })
  assert.ok(result.serialized.includes('#unused-owner{width:123px;}'))
  assert.deepEqual(pageErrors, [])
})

test('complex selector functions keep their ancestor constraint through production import', async ({
  page,
}) => {
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
  const result = await page.evaluate(async () => {
    const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
    const { connectCanvasStyles, parseCanvasCss, readCanvasCss } =
      await import('/modules/studio/src/nativeCanvas.ts')
    const { planDesktopCardResize } = await import('/modules/studio/src/resizeStyles.ts')
    const { validateMarkup } = await import('/packages/content-contracts/src/cms-markup.ts')
    const host = globalThis.document.createElement('div')
    globalThis.document.body.append(host)
    const editor = cmsGrapes.init({
      container: host,
      storageManager: false,
      cssIcons: '',
      telemetry: false,
      avoidInlineStyle: true,
      components:
        '<div id="complex-holder"><section class="owner"><div id="inside-a" class="a">A</div><div id="inside-b" class="b">B</div><div id="inside-c" class="c">C</div></section><div id="outside-b" class="b">Outside</div><div id="--cms-internal-selector-0">Owner ID</div></div>',
      deviceManager: { devices: [{ id: 'Desktop', width: '1440px', widthMedia: '769px' }] },
    })
    const release = connectCanvasStyles(editor)
    await new Promise((resolve) => editor.on('load', resolve))
    const doc = editor.Canvas.getDocument()
    const view = doc.defaultView
    const policy = {
      siteOrigin: globalThis.location.origin,
      storageOrigin: 'https://storage.example.test',
    }
    const source =
      '#complex-holder{width:600px}.owner{width:400px}.owner :nth-child(n of .a,.b,.c){width:150px}#--cms-internal-selector-0{width:175px}'
    validateMarkup('', source, policy)
    const measure = () =>
      ['inside-a', 'inside-b', 'inside-c', 'outside-b', '--cms-internal-selector-0'].map(
        (id) => doc.getElementById(id).getBoundingClientRect().width,
      )
    try {
      editor.Css.getAll().reset(globalThis.structuredClone(parseCanvasCss(source, editor)))
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const before = measure()
      const exported = readCanvasCss(editor)
      validateMarkup('', exported, policy)
      editor.Css.getAll().reset(globalThis.structuredClone(parseCanvasCss(exported, editor)))
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const restored = measure()
      const plan = planDesktopCardResize(editor, [editor.Components.getById('inside-b')], 0.8)
      plan.apply()
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const resized = measure()
      const finalCss = readCanvasCss(editor)
      validateMarkup('', finalCss, policy)
      return {
        before,
        restored,
        resized,
        exported,
        finalCss,
        ownerIdWidth: editor.Css.getIdRule('--cms-internal-selector-0', {
          mediaText: '',
        })?.getStyle()['width'],
      }
    } finally {
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      release()
      editor.destroy()
      host.remove()
    }
  })
  await test.info().attach('complex-selector-import', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  })
  assert.deepEqual(result.before, [150, 150, 150, 600, 175])
  assert.deepEqual(result.restored, result.before)
  assert.deepEqual(result.resized, [150, 120, 150, 600, 175])
  assert.ok(result.exported.includes('.owner :nth-child(n of.a,.b,.c)'))
  assert.ok(result.finalCss.includes('.owner :nth-child(n of.a,.b,.c)'))
  assert.equal(
    result.ownerIdWidth,
    '175px',
    'An admitted owner selector ID remains distinct from a temporary property marker',
  )
  walk(parse(result.finalCss), (node) => {
    if (node.type === 'Declaration') assert.ok(!node.property.startsWith('--cms-internal-'))
  })
  assert.deepEqual(errors, [])
})

test('resize styles use the native cascade and survive production import without probe state', async ({
  page,
}) => {
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
  const result = await page.evaluate(async () => {
    const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
    const { connectCanvasStyles, readCanvasCss, parseCanvasCss } =
      await import('/modules/studio/src/nativeCanvas.ts')
    const { planDesktopCardResize } = await import('/modules/studio/src/resizeStyles.ts')
    const { validateMarkup } = await import('/packages/content-contracts/src/cms-markup.ts')
    const host = globalThis.document.createElement('div')
    globalThis.document.body.append(host)
    const editor = cmsGrapes.init({
      container: host,
      storageManager: false,
      cssIcons: '',
      telemetry: false,
      avoidInlineStyle: true,
      selectorManager: { componentFirst: true },
      components:
        '<div id="holder" class="owner"><div id="probe-card" class="card">Card</div><div id="percent-parent"><div id="percent-inherit">Percent</div></div><div id="relative-parent"><div id="relative-inherit">Relative</div></div><div id="all-card">Reset</div><div id="ignored-card">Ignored</div><div id="invalid-card">Invalid var</div><div id="layer-holder"><div id="container-card" class="container-card">Container</div></div><div id="ordered-card">Ordered</div></div>',
      deviceManager: {
        devices: [
          { id: 'Wide', width: '1440px' },
          { id: 'Narrow', width: '820px' },
        ],
      },
    })
    const releaseStyles = connectCanvasStyles(editor)
    await new Promise((resolve) => editor.on('load', resolve))
    const doc = editor.Canvas.getDocument()
    const view = doc.defaultView
    const css =
      '#holder{width:800px;font-size:20px}' +
      '.owner .card,#unmatched{--owner-card-width:70%;width:var(--owner-card-width,60%);@supports(display:grid){&.special{width:80%}}}' +
      '#layer-holder{width:200px;container-type:inline-size}' +
      '#layer-holder{width:400px}@container(min-width:300px){.container-card{width:70%}}' +
      '@media(min-width:1000px){#probe-card{width:var(--owner-card-width,60%)!important}}' +
      '#percent-parent{width:70%}#percent-inherit{width:inherit;font-size:10px}' +
      '#relative-parent{font-size:20px;width:8em}#relative-inherit{font-size:10px;width:inherit}' +
      '#all-card{width:70%;zoom:2;all:initial!important;display:block!important;height:40px!important}' +
      '#ignored-card{width:70%;width:-1px!important}' +
      '#invalid-card{--invalid-width:unsupported;width:70%;width:var(--invalid-width)}' +
      '#ordered-card{width:70%;&.inactive{color:red}}' +
      '@media(min-width:1000px){#ordered-card{width:90%}}'
    const policy = {
      siteOrigin: globalThis.location.origin,
      storageOrigin: 'https://storage.example.test',
    }
    validateMarkup('', css, policy)
    editor.Css.getAll().reset(globalThis.structuredClone(parseCanvasCss(css, editor)))
    const ids = [
      'probe-card',
      'percent-inherit',
      'relative-inherit',
      'all-card',
      'ignored-card',
      'invalid-card',
      'container-card',
      'ordered-card',
    ]
    const components = ids.map((id) => editor.Components.getById(id))
    const measure = () => ids.map((id) => doc.getElementById(id).getBoundingClientRect().width)
    const settle = async (device, width) => {
      editor.setDevice(device)
      const deadline = globalThis.performance.now() + 5000
      let stable = 0
      while (stable < 2) {
        await new Promise((resolve) => view.requestAnimationFrame(resolve))
        stable =
          view.innerWidth === width &&
          Math.abs(editor.Canvas.getFrameEl().getBoundingClientRect().width - width) < 0.01
            ? stable + 1
            : 0
        if (globalThis.performance.now() > deadline)
          throw new Error(`Viewport did not settle at ${width}px`)
      }
    }
    const samples = []
    try {
      for (const [device, width] of [
        ['Narrow', 820],
        ['Wide', 1440],
        ['Narrow', 820],
      ]) {
        await settle(device, width)
        editor.clearDirtyCount()
        const model = JSON.stringify(editor.getProjectData())
        const exported = readCanvasCss(editor)
        const history = editor.UndoManager.getStack().length
        const before = measure()
        const plan = planDesktopCardResize(editor, components, 0.8)
        const passive = {
          model: model === JSON.stringify(editor.getProjectData()),
          export: exported === readCanvasCss(editor),
          history: history === editor.UndoManager.getStack().length,
          dirty: editor.getDirtyCount(),
          probes: [...doc.querySelectorAll('style')].some((style) =>
            style.textContent.includes('--cms-internal-resize-'),
          ),
        }
        plan.apply()
        await new Promise((resolve) => view.requestAnimationFrame(resolve))
        const after = measure()
        const serialized = readCanvasCss(editor)
        validateMarkup('', serialized, policy)
        editor.Css.getAll().reset(globalThis.structuredClone(parseCanvasCss(serialized, editor)))
        await new Promise((resolve) => view.requestAnimationFrame(resolve))
        const restored = measure()
        samples.push({ device, before, after, restored, passive, measurements: plan.measurements })
      }
      const serialized = readCanvasCss(editor)
      const card = doc.getElementById('probe-card')
      card.classList.add('special')
      const laterConditionalWidth = card.getBoundingClientRect().width
      card.classList.remove('special')
      doc.getElementById('holder').classList.remove('owner')
      const unmatchedWidth = card.getBoundingClientRect().width
      const model = JSON.stringify(editor.getProjectData())
      const exported = readCanvasCss(editor)
      const history = editor.UndoManager.getStack().length
      const original = components.at(-1).getEl
      let rejected = false
      try {
        components.at(-1).getEl = () => undefined
        planDesktopCardResize(editor, components, 0.8)
      } catch {
        rejected = true
      } finally {
        components.at(-1).getEl = original
      }
      return {
        samples,
        serialized,
        laterConditionalWidth,
        unmatchedWidth,
        failure: {
          rejected,
          model: model === JSON.stringify(editor.getProjectData()),
          export: exported === readCanvasCss(editor),
          history: history === editor.UndoManager.getStack().length,
          probes: [...doc.querySelectorAll('style')].some((style) =>
            style.textContent.includes('--cms-internal-resize-'),
          ),
        },
      }
    } finally {
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      releaseStyles()
      editor.destroy()
      host.remove()
    }
  })
  await test.info().attach('resize-native-cascade', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  })
  for (const sample of result.samples) {
    assert.deepEqual(sample.passive, {
      model: true,
      export: true,
      history: true,
      dirty: 0,
      probes: false,
    })
    for (const [index, width] of sample.after.entries()) {
      assert.ok(
        Math.abs(width / sample.before[index] - 0.8) < 0.015,
        `${sample.device} card ${index}: ${JSON.stringify(sample)}`,
      )
      assert.ok(
        Math.abs(sample.restored[index] - width) < 0.1,
        `Production reimport retains card ${index}`,
      )
    }
  }
  assert.equal(
    result.samples[0].measurements[1].width,
    '70%',
    'Inherited percentages retain native computed-value semantics',
  )
  assert.equal(
    result.samples[0].measurements[2].width,
    '160px',
    'Inherited em widths compute in the parent font context',
  )
  assert.equal(
    result.samples[0].before[6],
    280,
    'Branch probes preserve the original rule order and active container',
  )
  assert.equal(
    result.samples[1].before[7],
    720,
    'A later equal-specificity owner rule remains later when its viewport activates',
  )
  assert.ok(
    Math.abs(result.laterConditionalWidth - 640) < 0.1,
    'Later owner conditions keep their source order and selector specificity',
  )
  assert.ok(
    Math.abs(result.unmatchedWidth - 800) < 0.1,
    'A targeted override stops matching when its ancestor selector stops matching',
  )
  assert.ok(result.serialized.includes('--owner-card-width:70%'))
  assert.ok(result.serialized.includes('width:var(--owner-card-width,60%)'))
  assert.ok(!result.serialized.includes('--cms-internal-resize-'))
  assert.ok(
    (result.serialized.match(/:where\(#probe-card\)/g)?.length ?? 0) <= 3,
    'Repeated resizes update existing targeted declarations instead of nesting another override per event',
  )
  assert.deepEqual(result.failure, {
    rejected: true,
    model: true,
    export: true,
    history: true,
    probes: false,
  })
  assert.deepEqual(errors, [])
})

test('resize controls use current viewport geometry before deferred selection capture', async ({
  page,
}) => {
  await page.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
  const result = await page.evaluate(async () => {
    const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
    const { connectCanvasStyles, parseCanvasCss, readCanvasCss } =
      await import('/modules/studio/src/nativeCanvas.ts')
    const { connectHierarchicalResize } = await import('/modules/studio/src/hierarchicalResize.ts')
    const host = globalThis.document.createElement('div')
    globalThis.document.body.append(host)
    const editor = cmsGrapes.init({
      container: host,
      storageManager: false,
      cssIcons: '',
      telemetry: false,
      avoidInlineStyle: true,
      mediaCondition: 'min-width',
      selectorManager: { componentFirst: true },
      components:
        '<div id="quick-group" data-knc-fold="barber-marquee" data-knc-source="quick-group">' +
        [0, 1, 2, 3]
          .map((index) => `<div id="quick-${index}" data-knc-source="quick-${index}">Card</div>`)
          .join('') +
        '</div>',
      deviceManager: { devices: [{ id: 'Desktop', width: '1440px', widthMedia: '769px' }] },
    })
    const releaseStyles = connectCanvasStyles(editor)
    const releaseResize = connectHierarchicalResize(
      editor,
      () => false,
      () => 'light',
    )
    await new Promise((resolve) => editor.on('load', resolve))
    const frame = editor.Canvas.getFrameEl()
    const view = frame.contentWindow
    try {
      editor.Css.getAll().reset(
        globalThis.structuredClone(
          parseCanvasCss(
            '#quick-group{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}' +
              '#quick-group>div{height:100px}' +
              '@media(max-width:1000px){#quick-group{grid-template-columns:repeat(2,minmax(0,1fr))}}',
            editor,
          ),
        ),
      )
      editor.setDevice('Desktop')
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const group = editor.Components.getById('quick-group')
      const cards = group.components().models
      const read = () =>
        cards.map((card) => {
          const rect = card.getEl().getBoundingClientRect()
          return { width: rect.width, height: rect.height }
        })
      const attempts = []
      // Each change stays in this task: the iframe's resize event and the parent
      // capture RAF cannot run between selection, the new viewport and the control.
      for (const [component, width, axis] of [
        [group, 820, 'height'],
        [group, 1440, 'height'],
        [cards[0], 820, 'width'],
      ]) {
        editor.select(component)
        frame.parentElement.style.transition = 'none'
        editor.Canvas.getFrame().set({ width: `${width}px` }, { noUndo: 1 })
        // FrameWrapView applies this exact style from a zero-delay debounced listener.
        // Apply its pending DOM width now so input can precede that listener/resize RAF.
        frame.parentElement.style.width = `${width}px`
        const frameWidth = frame.getBoundingClientRect().width
        if (view.innerWidth !== width || Math.abs(frameWidth - width) > 0.01)
          throw new Error(`The fixture viewport did not change: ${view.innerWidth}/${frameWidth}`)
        const rect = component.getEl().getBoundingClientRect()
        const before = read()
        editor.getSelectedToStyle().addStyle({ [axis]: `${Math.round(rect[axis] * 0.8)}px` })
        attempts.push({ width, axis, before, after: read() })
      }
      editor.select(cards[0])
      cards[0].addStyle({ width: '75%' })
      const before = read()
      const rect = cards[0].getEl().getBoundingClientRect()
      editor.getSelectedToStyle().addStyle({ height: `${Math.round(rect.height * 0.8)}px` })
      attempts.push({ width: 820, axis: 'height', before, after: read() })
      return { attempts, ownerWidth: cards[0].getStyle().width, css: readCanvasCss(editor) }
    } finally {
      releaseResize()
      // GrapesJS schedules its selection/property refresh with a zero-delay debounce.
      // Drain it while the editor is alive before releasing its selected collection.
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      releaseStyles()
      editor.destroy()
      host.remove()
    }
  })
  await test.info().attach('resize-current-viewport', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  })
  for (const attempt of result.attempts)
    for (const [index, after] of attempt.after.entries()) {
      assert.ok(
        Math.abs(after.width / attempt.before[index].width - 0.8) < 0.02,
        `Current ${attempt.width}px ${attempt.axis} width: ${JSON.stringify(attempt)}`,
      )
      assert.ok(
        Math.abs(after.height / attempt.before[index].height - 0.8) < 0.02,
        `Current ${attempt.width}px ${attempt.axis} height: ${JSON.stringify(attempt)}`,
      )
    }
  assert.equal(
    result.ownerWidth,
    '75%',
    'Pre-proposal width replaces the earlier selection snapshot',
  )
})

test('native dimension edits materialize inactive owner priorities before export and remount', async ({
  page,
}) => {
  await page.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
  const result = await page.evaluate(async () => {
    const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
    const { connectCanvasStyles, parseCanvasCss, readCanvasCss, nativeCanvas, exportNativeCanvas } =
      await import('/modules/studio/src/nativeCanvas.ts')
    const { planDesktopCardResize } = await import('/modules/studio/src/resizeStyles.ts')
    const host = globalThis.document.createElement('div')
    globalThis.document.body.append(host)
    const editor = cmsGrapes.init({
      container: host,
      storageManager: false,
      cssIcons: '',
      telemetry: false,
      avoidInlineStyle: true,
      selectorManager: { componentFirst: true },
      components:
        '<div id="native-holder" data-knc-native="1"><div id="native-card" data-knc-baseline="{}" data-knc-light="height:100px"></div><div id="native-token" class="owner-token" data-knc-baseline="{}" data-knc-light="height:100px"></div><div id="native-reset" data-knc-baseline="{}" data-knc-light="height:100px"></div><div id="native-late-token" class="owner-token" data-knc-baseline="{}" data-knc-light="height:100px"></div><div id="native-untargeted" data-knc-baseline="{}" data-knc-light="height:100px"></div></div>',
      deviceManager: {
        devices: [
          { id: 'Wide', width: '1440px' },
          { id: 'Narrow', width: '820px' },
        ],
      },
    })
    const releaseStyles = connectCanvasStyles(editor)
    await new Promise((resolve) => editor.on('load', resolve))
    const view = editor.Canvas.getDocument().defaultView
    const cards = ['native-card', 'native-token', 'native-reset', 'native-late-token'].map((id) =>
      editor.Components.getById(id),
    )
    const read = () =>
      cards.map((card) => {
        const rect = card.getEl().getBoundingClientRect()
        return { width: rect.width, height: rect.height }
      })
    const settle = async (device, width) => {
      editor.setDevice(device)
      const deadline = globalThis.performance.now() + 5000
      while (view.innerWidth !== width) {
        await new Promise((resolve) => view.requestAnimationFrame(resolve))
        if (globalThis.performance.now() > deadline) throw new Error('Viewport did not settle')
      }
    }
    try {
      editor.Css.getAll().reset(
        globalThis.structuredClone(
          parseCanvasCss(
            '#native-holder{width:800px}#native-holder>div{height:100px}' +
              '#native-card{width:70%;zoom:0.8}' +
              '.owner-token{--owner-card-width:70%;width:var(--owner-card-width)}' +
              '#native-reset{width:70%;zoom:0.8}' +
              '#native-untargeted{width:33%;zoom:0.9;color:blue}' +
              '@media(min-width:1000px){#native-holder #native-card,#native-holder #native-token{color:red}#native-card{inline-size:90%;zoom:1.1}#native-reset{all:initial;display:block;height:100px}#native-late-token{all:initial;display:block;height:100px}}',
            editor,
          ),
        ),
      )
      await settle('Narrow', 820)
      const before = read()
      const target = editor.Css.getIdRule('native-card', { mediaText: '' })
      planDesktopCardResize(editor, cards, 0.8, {
        target,
        style: target.getStyle('', { withNested: true }),
        mode: 'light',
      }).apply()
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const after = read()
      const live = readCanvasCss(editor)
      await settle('Wide', 1440)
      const wide = read()
      const exported = exportNativeCanvas(editor.getHtml({ cleanId: false }), live, 'light')
      const restored = nativeCanvas(
        { html: exported.html, css: { light: exported.css, dark: exported.css } },
        'light',
      )
      editor.Css.getAll().reset(globalThis.structuredClone(parseCanvasCss(restored.css, editor)))
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const restoredWide = read()
      await settle('Narrow', 820)
      const restoredNarrow = read()
      return { before, after, wide, restoredWide, restoredNarrow, live }
    } finally {
      releaseStyles()
      editor.destroy()
      host.remove()
    }
  })
  await test.info().attach('native-resize-priorities', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  })
  for (const [index, after] of result.after.entries()) {
    assert.ok(Math.abs(after.width / result.before[index].width - 0.8) < 0.015)
    assert.ok(Math.abs(after.height / result.before[index].height - 0.8) < 0.015)
    const expected = [
      { width: 720, height: 110 }, // A later logical declaration beats an earlier projection.
      { width: 448, height: 80 }, // A fresh fallback has no competing wide rule.
      { width: 800, height: 100 }, // A later all reset beats an earlier zoom projection.
      { width: 800, height: 80 }, // A newly appended fallback follows the earlier all reset.
    ][index]
    assert.ok(
      Math.abs(result.wide[index].width - expected.width) < 0.1,
      'Inactive logical width or all reset becomes active',
    )
    assert.ok(
      Math.abs(result.wide[index].height - expected.height) < 0.1,
      'Inactive zoom or all reset becomes active',
    )
    assert.ok(Math.abs(result.restoredWide[index].width - result.wide[index].width) < 0.1)
    assert.ok(Math.abs(result.restoredWide[index].height - result.wide[index].height) < 0.1)
    assert.ok(Math.abs(result.restoredNarrow[index].width - after.width) < 0.1)
    assert.ok(Math.abs(result.restoredNarrow[index].height - after.height) < 0.1)
  }
  assert.ok(result.live.includes('--owner-card-width:70%;width:var(--owner-card-width);'))
  const priorities = []
  const expectedUntouched = new Map([
    ['.owner-token|--owner-card-width', '70%'],
    ['.owner-token|width', 'var(--owner-card-width)'],
    ['#native-untargeted|width', '33%'],
    ['#native-untargeted|zoom', '0.9'],
    ['#native-untargeted|color', 'blue'],
    ['#native-holder #native-card|color', 'red'],
    ['#native-holder #native-token|color', 'red'],
  ])
  const untouched = new Map()
  walk(parse(result.live), {
    visit: 'Rule',
    enter(rule) {
      if (rule.prelude.type !== 'SelectorList') return
      for (const branch of rule.prelude.children) {
        const selector = generate(branch)
        for (const declaration of rule.block.children)
          if (declaration.type === 'Declaration') {
            if (
              ['#native-card', '#native-token', '#native-reset', '#native-late-token'].includes(
                selector,
              ) &&
              ['width', 'zoom', 'inline-size', 'all'].includes(declaration.property)
            )
              priorities.push(Boolean(declaration.important))
            const key = `${selector}|${declaration.property}`
            if (expectedUntouched.has(key)) {
              const entries = untouched.get(key) ?? []
              entries.push({
                value: generate(declaration.value),
                important: Boolean(declaration.important),
              })
              untouched.set(key, entries)
            }
          }
      }
    },
  })
  assert.ok(priorities.length >= 10)
  assert.ok(
    priorities.every(Boolean),
    'Active and inactive native owner dimensions share persisted priority',
  )
  for (const [key, value] of expectedUntouched)
    assert.deepEqual(
      untouched.get(key),
      [{ value, important: false }],
      `${key}: the authored declaration exists once with its original value and priority`,
    )
})

test('resize edits underlying styles while paused owner keyframes remain authoritative', async ({
  page,
}) => {
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
  const result = await page.evaluate(async () => {
    const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
    const { connectCanvasStyles, readCanvasCss, parseCanvasCss, parseCanvasSheet } =
      await import('/modules/studio/src/nativeCanvas.ts')
    const { planDesktopCardResize } = await import('/modules/studio/src/resizeStyles.ts')
    const { validateMarkup } = await import('/packages/content-contracts/src/cms-markup.ts')
    const host = globalThis.document.createElement('div')
    globalThis.document.body.append(host)
    const editor = cmsGrapes.init({
      container: host,
      storageManager: false,
      cssIcons: '',
      telemetry: false,
      avoidInlineStyle: true,
      selectorManager: { componentFirst: true },
      components:
        '<div id="animation-holder"><div id="animated-card">Edited</div><div id="animation-peer">Other animation user</div></div>',
      deviceManager: { devices: [{ id: 'Desktop', width: '1440px', widthMedia: '769px' }] },
    })
    const release = connectCanvasStyles(editor)
    await new Promise((resolve) => editor.on('load', resolve))
    const doc = editor.Canvas.getDocument()
    const view = doc.defaultView
    const policy = {
      siteOrigin: globalThis.location.origin,
      storageOrigin: 'https://storage.example.test',
    }
    const css =
      '#animation-holder{width:800px}#animated-card,#animation-peer{width:70%;height:40px;zoom:1;animation:owner-size 10s linear paused;animation-delay:-5s}@keyframes owner-size{from{width:100%;zoom:1}to{width:50%;zoom:2}}'
    validateMarkup('', css, policy)
    editor.Css.getAll().reset(globalThis.structuredClone(parseCanvasCss(css, editor)))
    const snapshot = () =>
      ['animated-card', 'animation-peer'].map((id) => {
        const element = doc.getElementById(id)
        const rect = element.getBoundingClientRect()
        return { width: rect.width, height: rect.height, zoom: view.getComputedStyle(element).zoom }
      })
    const keyframes = () =>
      JSON.stringify(
        parseCanvasSheet(readCanvasCss(editor))
          .children.toArray()
          .find((node) => node.type === 'Atrule' && node.name === 'keyframes'),
      )
    try {
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const before = snapshot()
      const frames = keyframes()
      const plan = planDesktopCardResize(editor, [editor.Components.getById('animated-card')], 0.8)
      plan.apply()
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const active = snapshot()
      const framesUnchanged = frames === keyframes()
      const exported = readCanvasCss(editor)
      validateMarkup('', exported, policy)
      editor.Css.getAll().reset(globalThis.structuredClone(parseCanvasCss(exported, editor)))
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      const restored = snapshot()
      const target = editor.Css.getIdRule('animated-card', { mediaText: '' })
      if (!target) throw new Error('The underlying component rule must remain editable')
      target.addStyle({ animation: 'none!important' })
      await new Promise((resolve) => view.requestAnimationFrame(resolve))
      return {
        before,
        active,
        restored,
        removed: snapshot(),
        framesUnchanged,
        measurements: plan.measurements,
        probes: readCanvasCss(editor).includes('--cms-internal-resize-'),
      }
    } finally {
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
      release()
      editor.destroy()
      host.remove()
    }
  })
  await test.info().attach('resize-owner-animation', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  })
  assert.deepEqual(
    result.active,
    result.before,
    'Active owner animation keeps authority over normal dimension edits',
  )
  assert.deepEqual(
    result.restored,
    result.before,
    'Production reimport preserves the paused animation',
  )
  assert.deepEqual(
    result.measurements.map(({ width, zoom }) => ({ width, zoom })),
    [{ width: '70%', zoom: 1 }],
  )
  assert.ok(
    Math.abs(result.removed[0].width - 448) < 0.1,
    'Removing the animation exposes the edited underlying percentage width',
  )
  assert.ok(
    Math.abs(result.removed[0].height - 32) < 0.1,
    'Removing the animation exposes the edited underlying zoom',
  )
  assert.deepEqual(
    result.removed[1],
    result.before[1],
    'Other animation users retain their geometry',
  )
  assert.equal(result.framesUnchanged, true)
  assert.equal(result.probes, false)
  assert.deepEqual(errors, [])
})

// Freeze idle work without freezing input, animation frames or the editor's export timers.
async function holdAboutIdle(page) {
  await page.addInitScript(() => {
    globalThis.cmsIdleCallbacks = new Map()
    let id = 0
    globalThis.requestIdleCallback = (callback) => {
      globalThis.cmsIdleCallbacks.set(++id, callback)
      return id
    }
    globalThis.cancelIdleCallback = (key) => globalThis.cmsIdleCallbacks.delete(key)
  })
}

/** The adopted fixture, with `aboutCss` appended to each of its stored About sheets and `homeCss`
 * to each of its stored Home sheets. `prepare` may change the stored presentation further. */
async function openAdoptedFixture(page, context, { aboutCss = '', homeCss = '', prepare } = {}) {
  const raw = {
    ...emptyDocument(),
    presentation: JSON.parse(
      gunzipSync(await readFile(new URL('./fixtures/presentation.json.gz', import.meta.url))),
    ).presentation,
  }
  for (const variant of Object.values(
    raw.presentation.pages.find((item) => item.path === '/about').content,
  ))
    for (const mode of ['light', 'dark']) variant.css[mode] += aboutCss
  for (const variant of Object.values(
    raw.presentation.pages.find((item) => item.path === '/').content,
  ))
    for (const mode of ['light', 'dark']) variant.css[mode] += homeCss
  prepare?.(raw.presentation)
  await page.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
  // This is the pre-E6 adoption baseline, including legal and marquee migrations.
  const adopted = await page.evaluate(async (doc) => {
    const { normalizeDocument } = await import('/modules/studio/src/normalizeDocument.ts')
    return normalizeDocument(doc)
  }, raw)
  const backend = await nativeBackend(context, raw)
  await context.route('**/cms-public/source', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html data-knc-source-listening="1"><script>addEventListener("message",e=>{document.documentElement.dataset.kncSourceError=e.data.id;document.documentElement.dataset.kncSourceFailure="Offline source"})</script></html>',
    }),
  )
  await page.evaluate(async () =>
    (await import('/tools/e2e/admin-harness.tsx')).mountCmsStudioHarness(),
  )
  await page
    .frameLocator('.gjs-frame')
    .first()
    .locator('[data-knc-surface="desktop-home"]')
    .waitFor({ timeout: 90000 })
  return { backend, adopted }
}

test('English About copy publishes from an existing Home capture within the CSS limit', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  // A published capture still holds both old About previews, unlike the adopted base fixture.
  const liveHome = JSON.parse(
    gunzipSync(
      await readFile(new URL('./fixtures/home-about-capture.en.json.gz', import.meta.url)),
    ),
  )
  const { backend, adopted } = await openAdoptedFixture(page, context, {
    prepare(presentation) {
      presentation.pages.find((item) => item.path === '/').content.en = liveHome
    },
  })
  const aboutOf = (document) =>
    document.presentation.pages.find((item) => item.path === '/about').content
  await page.getByRole('button', { name: 'EN', exact: true }).click()
  await page.getByRole('button', { name: 'Ljus', exact: true }).click()
  const text = 'Craft, care and a fresh perspective.'
  await page.evaluate(async (text) => {
    const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
    const [heading, ...others] = cmsGrapes.editors.at(-1).getWrapper().find('#om-oss-heading')
    if (!heading?.getEl()?.closest('[data-editor-about-slot]') || others.length)
      throw new Error('The composed About must hold the one editable heading')
    heading.components(text)
  }, text)
  await page.getByRole('button', { name: 'Mobil', exact: true }).click()
  await page.getByRole('button', { name: 'Dator', exact: true }).click()
  await page.getByRole('button', { name: 'Publicera', exact: true }).click()
  await expect(page.locator('.cms-status')).toHaveText(/^Publicerad/, { timeout: 45000 })
  const saved = aboutOf(backend.document)
  assert.ok(saved.en.html.includes(text), 'The English edit reaches the saved About page')
  assert.equal(saved.sv.html, aboutOf(adopted).sv.html, 'Swedish copy stays unchanged')
  const home = backend.document.presentation.pages.find((item) => item.path === '/')
  assert.ok(home.content.en.css.light.length <= 100000, 'A text edit stays publishable')
  await page.reload()
  await page.evaluate(async () =>
    (await import('/tools/e2e/admin-harness.tsx')).mountCmsStudioHarness(),
  )
  await page.getByRole('button', { name: 'EN', exact: true }).click()
  await expect(page.frameLocator('.gjs-frame').first().locator('#om-oss-heading')).toHaveText(text)

  // Recover a draft already rejected by the old exporter, without requiring another edit.
  const recoveredText = 'My English copy survived the failed save.'
  await page.evaluate(
    async ({ text, recoveredText }) => {
      const { cmsApi } = await import('/modules/studio/src/api.ts')
      const { cmsBackups } = await import('/modules/studio/src/backup.ts')
      const state = await cmsApi.state()
      const draft = globalThis.structuredClone(state.document)
      const about = draft.presentation.pages.find((item) => item.path === '/about')
      about.content.en.html = about.content.en.html.replace(text, recoveredText)
      const leaked = Array.from(
        { length: 2200 },
        (_, index) => `#preview-desktop-home-${index + 10000}{padding:17px;color:red}`,
      ).join('')
      for (const owner of draft.presentation.pages.filter((item) =>
        ['/', '/about'].includes(item.path),
      ))
        owner.content.en.css.light += leaked
      const session = await cmsBackups()
      session.schedule(
        {
          document: draft,
          base: state.document,
          revision: state.revision,
          fingerprint: state.fingerprint,
        },
        (error) => {
          throw error
        },
      )
      await session.flush()
    },
    { text, recoveredText },
  )
  await page.reload()
  await page.evaluate(async () =>
    (await import('/tools/e2e/admin-harness.tsx')).mountCmsStudioHarness(),
  )
  await page.getByRole('button', { name: 'Publicera', exact: true }).click()
  await expect(page.locator('.cms-status')).toHaveText(/^Publicerad/, { timeout: 45000 })
  assert.ok(
    aboutOf(backend.document).en.html.includes(recoveredText),
    'Recovered copy is published',
  )
  for (const owner of backend.document.presentation.pages.filter((item) =>
    ['/', '/about'].includes(item.path),
  )) {
    assert.ok(owner.content.en.css.light.length <= 100000)
    assert.ok(!owner.content.en.css.light.includes('#preview-desktop-home-10000{'))
  }
})

for (const trigger of ['switch', 'idle', 'layers']) {
  test(`inactive About is built on ${trigger}, once, without changing adopted saved bytes`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await holdAboutIdle(page)
    const { backend, adopted } = await openAdoptedFixture(page, context)
    const before = Buffer.from(JSON.stringify(adopted))
    const frame = page.frameLocator('.gjs-frame').first()
    const preview = frame.locator('[id^="preview-shared-"]')
    assert.equal(await preview.count(), 0, 'No inactive About copy exists before switch or idle')
    assert.equal(
      await frame.locator('[data-editor-about-slot] [data-knc-surface="about"]').count(),
      1,
    )
    if (trigger === 'idle') {
      await page.waitForFunction(() => globalThis.cmsIdleCallbacks.size > 0)
      await page.evaluate(() => {
        for (const [key, callback] of globalThis.cmsIdleCallbacks) {
          globalThis.cmsIdleCallbacks.delete(key)
          callback({ didTimeout: false, timeRemaining: () => 50 })
        }
      })
      assert.ok((await preview.count()) > 0, 'Idle constructs the inactive copy')
    }
    if (trigger === 'layers') {
      await page.getByRole('tab', { name: 'Lager', exact: true }).click()
      assert.ok((await preview.count()) > 0, 'Layers constructs the inactive copy before idle')
      assert.equal(
        await page.locator('.cms-editor-canvas').getAttribute('data-cms-about-preview-ready'),
        'true',
      )
      await page.getByRole('tab', { name: 'Design', exact: true }).click()
    }
    await page.evaluate(async () => {
      const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
      globalThis.cmsAboutOwner = cmsGrapes.editors
        .at(-1)
        .getWrapper()
        .find('[data-knc-surface="about"]')[0]
    })
    const work = await page.evaluate(
      () => globalThis.performance.getEntriesByName('cms:startup:work').length,
    )
    assert.ok(work >= 5, 'Startup is split into separately timed passes')
    let firstSwitch = true
    for (const name of ['Mobil', 'Dator', 'EN', 'Mobil', 'SV', 'Dator', 'Mörk', 'Ljus']) {
      await page.getByRole('button', { name, exact: true }).click()
      const device = ['Mobil'].includes(name) ? 'mobile' : name === 'Dator' ? 'desktop' : null
      if (device)
        await frame
          .locator(`[data-knc-surface="${device}-home"] [data-knc-surface="about"]`)
          .waitFor()
      if (name === 'Mobil') {
        assert.ok(
          (await preview.count()) > 0,
          'First switch constructs the preview before moving ownership',
        )
      }
      if (name === 'Mobil' && firstSwitch) {
        assert.equal(
          await page.evaluate(async () => {
            const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
            return (
              globalThis.cmsAboutOwner ===
              cmsGrapes.editors.at(-1).getWrapper().find('[data-knc-surface="about"]')[0]
            )
          }),
          true,
        )
        firstSwitch = false
      }
    }
    // Subsequent language/theme imports retain both trees for the existing model update path.
    const ids = await preview.evaluateAll((nodes) => nodes.map((node) => node.id).sort())
    assert.ok(ids.length > 0, 'The inactive copy survives language and theme changes')
    assert.equal(new Set(ids).size, ids.length, 'Preview identities are unique')
    await page.getByRole('button', { name: 'Mobil', exact: true }).click()
    await page.getByRole('button', { name: 'Dator', exact: true }).click()
    assert.deepEqual(await preview.evaluateAll((nodes) => nodes.map((node) => node.id).sort()), ids)
    await page.getByRole('button', { name: 'Publicera', exact: true }).click()
    await expect(page.locator('.cms-status')).toHaveText(/^Publicerad/, { timeout: 45000 })
    assert.equal(
      Buffer.compare(Buffer.from(JSON.stringify(backend.document)), before),
      0,
      'Device/language/theme changes and idle previews preserve every adopted document byte',
    )
  })
}

test('inactive About stays absent until idle and idle does not swallow a pending owner edit', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await holdAboutIdle(page)
  await openAdoptedFixture(page, context)
  const frame = page.frameLocator('.gjs-frame').first()
  assert.equal(await frame.locator('[id^="preview-shared-"]').count(), 0)
  await page.waitForFunction(() => globalThis.cmsIdleCallbacks.size > 0)
  await page.evaluate(async () => {
    const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
    const editor = cmsGrapes.editors.at(-1)
    const about = editor.getWrapper().find('[data-knc-surface="about"]')[0]
    about.find('h2')[0].components('Owner edit before idle')
    for (const [key, callback] of globalThis.cmsIdleCallbacks) {
      globalThis.cmsIdleCallbacks.delete(key)
      callback({ didTimeout: false, timeRemaining: () => 50 })
    }
  })
  await page.getByRole('button', { name: 'Mobil', exact: true }).click()
  await frame
    .locator('[data-knc-surface="mobile-home"] [data-knc-surface="about"]')
    .getByText('Owner edit before idle', { exact: true })
    .waitFor()
  await page.getByRole('button', { name: 'EN', exact: true }).click()
  await page.getByRole('button', { name: 'SV', exact: true }).click()
  await frame
    .locator('[data-knc-surface="about"]')
    .getByText('Owner edit before idle', { exact: true })
    .waitFor()
})
test('cms-composition-roundtrip', async ({ page }) => {
  const base = harnessOrigin
  assert.equal(new URL(base).hostname, '127.0.0.1')
  await page.goto(`${base}/tools/e2e/admin-harness.html`)
  const result = await page.evaluate(async () => {
    const { emptyDocument } = await import('/packages/content-contracts/src/cms.ts')
    const { composedCanvas, extractComposedAbout, stripComposedCanvas } =
      await import('/modules/studio/src/composedCanvas.ts')
    const shared = 'section{box-sizing:border-box}@media(min-width:769px){h2{line-height:1.3}}'
    const make = (path, html, css) => ({
      id: path,
      path,
      kind: 'page',
      name: { sv: path, en: path },
      title: { sv: '', en: '' },
      description: { sv: '', en: '' },
      inMenu: true,
      content: {
        sv: { html, css: { light: css, dark: css } },
        en: { html, css: { light: css, dark: css } },
      },
    })
    const document = emptyDocument()
    const home = make(
      '/',
      '<div data-knc-native="1"><div data-knc-surface="desktop-home"><h1 id="home-heading">Home</h1><div data-knc-slot="desktop-about"><section aria-labelledby="about-heading"></section></div></div><div data-knc-surface="mobile-home"><div data-knc-slot="mobile-about"><section aria-labelledby="about-heading"></section></div></div></div>',
      shared,
    )
    const about = make(
      '/about',
      '<div data-knc-native="1"><section data-knc-surface="about" id="about" aria-labelledby="about-heading"><h2 id="about-heading">About</h2></section></div>',
      shared,
    )
    document.presentation.pages = [home, about]
    const initial = composedCanvas(home, document.presentation, 'sv', 'light')
    const repeatedSharedRules = initial.css.split('section{box-sizing:border-box}').length - 1
    const lengths = []
    for (let i = 0; i < 8; i++) {
      const canvas = composedCanvas(
        home,
        document.presentation,
        'sv',
        'light',
        'default',
        i % 2 ? 'Mobile' : 'Desktop',
      )
      canvas.css += `#about-heading{font-size:${20 + i}px}`
      const extracted = extractComposedAbout(canvas.html, canvas.css, about.content.sv.html)
      const stripped = stripComposedCanvas(canvas.html, canvas.css)
      home.content.sv = { html: stripped.html, css: { light: stripped.css, dark: shared } }
      about.content.sv = { html: extracted.html, css: { light: extracted.css, dark: shared } }
      lengths.push([stripped.css.length, extracted.css.length])
    }
    const canvas = composedCanvas(home, document.presentation, 'sv', 'light')
    canvas.css += '#home-heading,#about-heading{color:purple}'
    const homeCss = stripComposedCanvas(canvas.html, canvas.css).css
    const host = globalThis.document.createElement('div')
    const style = globalThis.document.createElement('style')
    style.textContent = homeCss
    const title = globalThis.document.createElement('h1')
    title.id = 'home-heading'
    title.textContent = 'Home'
    host.append(style, title)
    globalThis.document.body.append(host)
    const homeColor = globalThis.getComputedStyle(host.querySelector('h1')).color
    host.remove()
    return { lengths, homeColor, repeatedSharedRules, aboutCss: about.content.sv.css.light }
  })
  console.log(JSON.stringify({ roundtripLengths: result.lengths, homeColor: result.homeColor }))
  assert.equal(
    result.repeatedSharedRules,
    1,
    'Home must not import identical shared styles for each About preview',
  )
  assert.ok(
    result.lengths.every(([home, about]) => home < 2000 && about < 2000),
    'Repeated unified edits must not amplify shared styles exponentially',
  )
  assert.equal(
    result.homeColor,
    'rgb(128, 0, 128)',
    'Splitting a mixed selector must retain the Home part',
  )
  assert.match(result.aboutCss, /font-size:27px/)
  console.log('PASS Home/About composition: bounded roundtrips and mixed-selector ownership')
})

// The stored Desktop width has no !important, which native export adds. That is no owner edit.
for (const [label, width] of [
  ['a normal', '200px'],
  // Control: export keeps a stored !important width as it is.
  ['an !important', '200px!important'],
]) {
  test(`a text edit leaves ${label} conditional Desktop width out of the other About sheets`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const rule = `@media (min-width:769px){@supports (display:grid){#om-oss-heading{width:${width}}}}`
    const { backend, adopted } = await openAdoptedFixture(page, context, { aboutCss: rule })
    const aboutOf = (document) =>
      document.presentation.pages.find((item) => item.path === '/about').content
    const stored = aboutOf(adopted)
    for (const lang of ['sv', 'en']) {
      assert.match(stored[lang].html, /<h2 id="om-oss-heading"/, `${lang}: the heading has its id`)
      for (const mode of ['light', 'dark'])
        assert.ok(stored[lang].css[mode].includes(rule), `${lang}/${mode}: adoption keeps the rule`)
    }
    const text = 'Hantverk efter en textändring'
    await page.evaluate(async (text) => {
      const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
      const [heading, ...others] = cmsGrapes.editors.at(-1).getWrapper().find('#om-oss-heading')
      if (!heading?.getEl()?.closest('[data-editor-about-slot]') || others.length)
        throw new Error('The composed About must hold the one editable heading')
      heading.components(text)
    }, text)
    await page.getByRole('button', { name: 'Publicera', exact: true }).click()
    await expect(page.locator('.cms-status')).toHaveText(/^Publicerad/, { timeout: 45000 })
    const saved = aboutOf(backend.document)
    assert.ok(saved.sv.html.includes(text), 'The text edit reaches the About page')
    // English Mobile: a 40px native base width meets the stored Desktop-only width.
    const probe = await context.newPage()
    await probe.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
    const [before, after] = await probe.evaluate(
      (sheets) =>
        sheets.map((css) => {
          const frame = globalThis.document.createElement('iframe')
          frame.style.width = '390px'
          frame.style.height = '200px'
          frame.style.border = '0'
          globalThis.document.body.append(frame)
          const doc = frame.contentDocument
          doc.open()
          doc.write(
            `<!doctype html><html><head><style>html,body{margin:0}${css}</style></head><body><h2 id="om-oss-heading" style="width:40px">Craft</h2></body></html>`,
          )
          doc.close()
          const width = doc.getElementById('om-oss-heading').getBoundingClientRect().width
          frame.remove()
          return width
        }),
      [stored.en.css.light, saved.en.css.light],
    )
    assert.ok(before < 100, `The stored rule already sizes the EN Mobile heading: ${before}px`)
    assert.ok(Math.abs(after - before) < 0.5, `EN Mobile heading: ${before}px, then ${after}px`)
    for (const [lang, mode] of [
      ['sv', 'dark'],
      ['en', 'light'],
      ['en', 'dark'],
    ])
      assert.equal(saved[lang].css[mode], stored[lang].css[mode], `${lang}/${mode} changed`)
  })
}

// Home stores the same Desktop width for its own element. A text edit there is no owner edit.
for (const [label, width] of [
  ['a normal', '200px'],
  // Control: export keeps a stored !important width as it is.
  ['an !important', '200px!important'],
]) {
  test(`a Home text edit leaves ${label} conditional Desktop width out of the other Home sheets`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    // The native Home label "BARBERSHOP · GÖTEBORG"; its stored rule is empty in every sheet.
    const id = 'knc-desktop-home-0-i1-i0-i1'
    const rule = `@media (min-width:769px){@supports (display:grid){#${id}{width:${width}}}}`
    const { backend, adopted } = await openAdoptedFixture(page, context, { homeCss: rule })
    const homeOf = (document) =>
      document.presentation.pages.find((item) => item.path === '/').content
    const stored = homeOf(adopted)
    for (const lang of ['sv', 'en']) {
      assert.ok(stored[lang].html.includes(`id="${id}"`), `${lang}: the label has its id`)
      for (const mode of ['light', 'dark'])
        assert.ok(stored[lang].css[mode].includes(rule), `${lang}/${mode}: adoption keeps the rule`)
    }
    const text = 'Barbershop efter en textändring'
    await page.evaluate(
      async ({ id, text }) => {
        const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
        const [label, ...others] = cmsGrapes.editors.at(-1).getWrapper().find(`#${id}`)
        if (!label?.getEl()?.closest('[data-knc-surface="desktop-home"]') || others.length)
          throw new Error('Desktop Home must hold the one editable label')
        label.components(text)
      },
      { id, text },
    )
    await page.getByRole('button', { name: 'Publicera', exact: true }).click()
    await expect(page.locator('.cms-status')).toHaveText(/^Publicerad/, { timeout: 45000 })
    const saved = homeOf(backend.document)
    assert.ok(saved.sv.html.includes(text), 'The text edit reaches Home')
    for (const [lang, mode] of [
      ['sv', 'dark'],
      ['en', 'light'],
      ['en', 'dark'],
    ])
      assert.equal(saved[lang].css[mode], stored[lang].css[mode], `${lang}/${mode} changed`)
  })
}

// About may store a rule that also names a Home element by attribute. Only About's extract keeps
// that rule whole, and Home's export drops what is left of it. Home's part of the canvas before the
// edit drops it too, so the copy is no Home layout edit, also when the edit changes the copy.
for (const [label, edited] of [
  ['a Home text edit', ''],
  ['a Home text edit that also edits the copy', '310px'],
]) {
  test(`About's copy of a Home width stays out of the other Home sheets after ${label}`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const id = 'knc-desktop-home-0-i1-i0-i1'
    const homeRule = `[id="${id}"]{width:250px}`
    const aboutRule = `#om-oss-heading,[id="${id}"]{width:300px}`
    const { backend, adopted } = await openAdoptedFixture(page, context, {
      aboutCss: aboutRule,
      homeCss: homeRule,
    })
    const contentOf = (document, path) =>
      document.presentation.pages.find((item) => item.path === path).content
    const stored = contentOf(adopted, '/')
    for (const lang of ['sv', 'en'])
      for (const mode of ['light', 'dark']) {
        assert.ok(
          stored[lang].css[mode].includes(homeRule),
          `${lang}/${mode}: adoption keeps Home's rule`,
        )
        assert.ok(
          contentOf(adopted, '/about')[lang].css[mode].includes(aboutRule),
          `${lang}/${mode}: adoption keeps About's rule`,
        )
      }
    const text = 'Barbershop efter en textändring'
    await page.evaluate(
      async ({ id, text, edited }) => {
        const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
        const editor = cmsGrapes.editors.at(-1)
        const [label, ...others] = editor.getWrapper().find(`#${id}`)
        if (!label?.getEl()?.closest('[data-knc-surface="desktop-home"]') || others.length)
          throw new Error('Desktop Home must hold the one editable label')
        if (edited) {
          // No style control reaches this rule: GrapesJS gives a component only a rule without an
          // added selector. The edit goes to the canvas rule itself.
          const [rule, ...copies] = editor.Css.getAll().models.filter(
            (rule) =>
              !rule.getAtRule() &&
              rule.selectorsToString().replace(/\s/g, '') === `#om-oss-heading,[id="${id}"]`,
          )
          if (!rule || copies.length) throw new Error("The canvas must hold About's one copy")
          rule.addStyle({ width: edited })
        }
        label.components(text)
      },
      { id, text, edited },
    )
    await page.getByRole('button', { name: 'Publicera', exact: true }).click()
    await expect(page.locator('.cms-status')).toHaveText(/^Publicerad/, { timeout: 45000 })
    const saved = contentOf(backend.document, '/')
    assert.ok(saved.sv.html.includes(text), 'The text edit reaches Home')
    if (edited)
      assert.ok(
        contentOf(backend.document, '/about').sv.css.light.includes(
          `#om-oss-heading,[id="${id}"]{width:${edited}}`,
        ),
        'The edit of the copy reaches About',
      )
    for (const [lang, mode] of [
      ['sv', 'dark'],
      ['en', 'light'],
      ['en', 'dark'],
    ])
      assert.equal(saved[lang].css[mode], stored[lang].css[mode], `${lang}/${mode} changed`)
  })
}

// Home's sheets may store a body rule with geometry. The canvas binds it to its wrapper and the
// export names the body again, so a text edit is no layout edit. A sync would move the rule behind
// the rule that follows it.
test('a Home text edit leaves a body geometry rule followed by another rule out of the other Home sheets', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const id = 'knc-desktop-home-0-i1-i0-i1'
  const homeCss = 'html body{padding-top:0px}.cms-after-body{color:inherit}'
  const { backend, adopted } = await openAdoptedFixture(page, context, { homeCss })
  const homeOf = (document) => document.presentation.pages.find((item) => item.path === '/').content
  const stored = homeOf(adopted)
  for (const lang of ['sv', 'en'])
    for (const mode of ['light', 'dark'])
      assert.ok(
        stored[lang].css[mode].includes(homeCss),
        `${lang}/${mode}: adoption keeps the body rule and the rule after it`,
      )
  const text = 'Barbershop efter en textändring'
  await page.evaluate(
    async ({ id, text }) => {
      const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
      const [label, ...others] = cmsGrapes.editors.at(-1).getWrapper().find(`#${id}`)
      if (!label?.getEl()?.closest('[data-knc-surface="desktop-home"]') || others.length)
        throw new Error('Desktop Home must hold the one editable label')
      label.components(text)
    },
    { id, text },
  )
  await page.getByRole('button', { name: 'Publicera', exact: true }).click()
  await expect(page.locator('.cms-status')).toHaveText(/^Publicerad/, { timeout: 45000 })
  const saved = homeOf(backend.document)
  assert.ok(saved.sv.html.includes(text), 'The text edit reaches Home')
  for (const [lang, mode] of [
    ['sv', 'dark'],
    ['en', 'light'],
    ['en', 'dark'],
  ])
    assert.equal(saved[lang].css[mode], stored[lang].css[mode], `${lang}/${mode} changed`)
})

/** Each sheet's element `id` at Mobile and at Desktop width, painted as the Worker paints a native
 * page: the native style of the sheet's mode, from data-knc-dark or else data-knc-light, is the
 * element's inline style under the sheet. Also each width a rule for the element sets, with its
 * priority and the conditions around that rule. */
async function liveLayouts(context, id, sheets) {
  const probe = await context.newPage()
  try {
    await probe.goto(`${harnessOrigin}/tools/e2e/admin-harness.html`)
    return await probe.evaluate(
      ({ id, sheets }) =>
        sheets.map(({ html, css, mode }) => {
          const source = new globalThis.DOMParser()
            .parseFromString(html, 'text/html')
            .getElementById(id)
          const native =
            source?.getAttribute(`data-knc-${mode}`) ?? source?.getAttribute('data-knc-light')
          if (!source || typeof native !== 'string')
            throw new Error(`The markup must hold #${id} with its native style`)
          const render = (width) => {
            const frame = globalThis.document.createElement('iframe')
            frame.style.cssText = `width:${width}px;height:200px;border:0`
            globalThis.document.body.append(frame)
            const doc = frame.contentDocument
            doc.open()
            doc.write(
              `<!doctype html><html><head><style>html,body{margin:0}</style><style>${css}</style></head><body></body></html>`,
            )
            doc.close()
            const element = doc.createElement(source.localName)
            element.id = id
            element.setAttribute('style', native)
            element.textContent = 'Card'
            doc.body.append(element)
            const size = Math.round(element.getBoundingClientRect().width)
            const widths = []
            const visit = (rules, conditions) => {
              for (const rule of rules) {
                const kind = rule.constructor.name
                if (kind === 'CSSMediaRule')
                  visit(rule.cssRules, [...conditions, `@media${rule.media.mediaText}`])
                else if (kind === 'CSSSupportsRule')
                  visit(rule.cssRules, [...conditions, `@supports${rule.conditionText}`])
                else if (
                  kind === 'CSSStyleRule' &&
                  rule.selectorText === `#${id}` &&
                  rule.style.width
                )
                  widths.push({
                    width: rule.style.width,
                    priority: rule.style.getPropertyPriority('width'),
                    conditions: conditions.map((condition) => condition.replace(/\s/g, '')),
                  })
                else if (rule.cssRules)
                  visit(rule.cssRules, [
                    ...conditions,
                    rule.cssText.slice(0, rule.cssText.indexOf('{')),
                  ])
              }
            }
            visit(doc.styleSheets[1].cssRules, [])
            frame.remove()
            return { size, widths }
          }
          const mobile = render(390)
          return { mobile: mobile.size, desktop: render(1440).size, widths: mobile.widths }
        }),
      { id, sheets },
    )
  } finally {
    await probe.close()
  }
}

// Booking opens from the page list, in its default scene. Its banner line is one element with the
// same ID in both languages, 40px wide by its native style, and each Booking sheet stores a Desktop
// width for it under two conditions. Native export marks that width !important, which is no edit.
// Live, the Worker makes the native style the element's inline style, so a stored width paints only
// when it is !important: English stays 40px on both devices until a width edit reaches it. Export
// reads the draft before and after each edit. It flushes the canvas into the draft first, as
// Publicera does.
test('Booking from the page list leaves its other sheets after a text edit and syncs a width edit with its conditions', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const id = 'knc-desktop-booking-0-i1-i0-i1'
  const opening = `<div id="${id}" `
  const rule = `@media (min-width:769px){@supports (display:grid){#${id}{width:200px}}}`
  await openAdoptedFixture(page, context, {
    prepare: (presentation) => {
      const booking = presentation.pages.find((item) => item.path === '/booking')
      for (const variant of Object.values(booking.content)) {
        const start = variant.html.indexOf(opening)
        assert.ok(
          start >= 0 && !variant.html.includes(opening, start + 1),
          'Booking holds the banner line once',
        )
        const end = variant.html.indexOf('>', start)
        const tag = variant.html
          .slice(start, end)
          .replace(
            /data-knc-light="([^"]*)"/,
            (_, style) => `data-knc-light="${style} width: 40px;"`,
          )
        assert.match(tag, /^<div id="[^"]+" .* data-knc-light="[^"]* width: 40px;"$/)
        variant.html = variant.html.slice(0, start) + tag + variant.html.slice(end)
        for (const mode of ['light', 'dark']) variant.css[mode] += rule
      }
    },
  })
  await page
    .locator('.cms-editor-canvas[data-cms-canvas-ready="true"][aria-busy="false"]:not([inert])')
    .waitFor({ timeout: 90000 })
  const listed = page
    .locator('.cms-page-list')
    .getByRole('button', { name: 'Bokning', exact: true })
  await listed.click()
  await expect(listed).toHaveAttribute('aria-current', 'page')
  await page
    .frameLocator('.gjs-frame')
    .first()
    .locator(`[data-knc-surface="desktop-booking"] #${id}`)
    .waitFor()
  const panel = page.getByRole('dialog', { name: 'Utkast & backup', exact: true })
  const exported = async () => {
    await page.getByRole('button', { name: 'Utkast & backup', exact: true }).click()
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      panel.getByRole('button', { name: 'Export', exact: true }).click(),
    ])
    const path = await download.path()
    if (!path) throw new Error('The exported draft has no local file')
    const document = JSON.parse(await readFile(path, 'utf8'))
    await panel.getByRole('button', { name: 'Stäng panel', exact: true }).click()
    return document.presentation.pages.find((item) => item.path === '/booking').content
  }
  const conditions = ['@media(min-width:769px)', '@supports(display:grid)']
  // English holds the stored Desktop width, but not !important, so live it does not paint.
  const unpainted = {
    mobile: 40,
    desktop: 40,
    widths: [{ width: '200px', priority: '', conditions }],
  }
  const english = (content) =>
    liveLayouts(
      context,
      id,
      ['light', 'dark'].map((mode) => ({ html: content.en.html, css: content.en.css[mode], mode })),
    )
  // The draft before any edit: Booking's stored sheets.
  const stored = await exported()
  for (const lang of ['sv', 'en']) {
    assert.match(
      stored[lang].html,
      new RegExp(`${opening}[^>]* data-knc-light="[^"]* width: 40px;"`),
      `${lang}: Booking holds the banner line with its native width`,
    )
    for (const mode of ['light', 'dark'])
      assert.ok(stored[lang].css[mode].includes(rule), `${lang}/${mode}: Booking keeps the rule`)
  }
  assert.deepEqual(
    await english(stored),
    [unpainted, unpainted],
    'English paints 40px on Mobile and on Desktop before the edit, in light and in dark',
  )
  const text = 'Bokningsrad efter en textändring'
  await page.evaluate(
    async ({ id, text }) => {
      const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
      const [line, ...others] = cmsGrapes.editors.at(-1).getWrapper().find(`#${id}`)
      if (!line?.getEl()?.closest('[data-knc-surface="desktop-booking"]') || others.length)
        throw new Error('Desktop Booking must hold the one editable banner line')
      line.components(text)
    },
    { id, text },
  )
  const saved = await exported()
  assert.ok(saved.sv.html.includes(text), 'The text edit reaches Booking')
  for (const [lang, mode] of [
    ['sv', 'dark'],
    ['en', 'light'],
    ['en', 'dark'],
  ])
    assert.equal(saved[lang].css[mode], stored[lang].css[mode], `${lang}/${mode} changed`)
  assert.deepEqual(
    await english(saved),
    [unpainted, unpainted],
    'English paints 40px on Mobile and on Desktop after the text edit, as before it',
  )
  await page.evaluate(async (id) => {
    const { cmsGrapes } = await import('/tools/e2e/admin-harness.tsx')
    const scope = (rule) => {
      const keys = []
      for (let at = rule; at.isNested(); at = at.parentRule)
        keys.unshift(at.nestedStyleKey.replace(/\s/g, ''))
      return keys.join(' ')
    }
    // No style control reaches a rule nested in two conditions. The edit goes to that rule itself.
    const [rule, ...others] = cmsGrapes.editors
      .at(-1)
      .Css.getAll()
      .models.filter(
        (rule) =>
          rule.isNested() &&
          scope(rule) === `@media(min-width:769px) @supports(display:grid) &#${id}`,
      )
    if (!rule || others.length)
      throw new Error('The canvas must hold the one conditional rule for the banner line')
    rule.addStyle({ width: '300px' })
  }, id)
  const resized = await exported()
  const sheets = [
    ['sv', 'dark'],
    ['en', 'light'],
    ['en', 'dark'],
  ]
  const layouts = await liveLayouts(
    context,
    id,
    sheets.map(([lang, mode]) => ({
      html: resized[lang].html,
      css: resized[lang].css[mode],
      mode,
    })),
  )
  for (const [index, [lang, mode]] of sheets.entries())
    assert.deepEqual(
      layouts[index],
      {
        mobile: 40,
        desktop: 300,
        widths: [{ width: '300px', priority: 'important', conditions }],
      },
      `${lang}/${mode}: the width edit paints on Desktop only, from one !important rule under both conditions`,
    )
})
