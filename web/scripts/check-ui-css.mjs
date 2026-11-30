import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

function read(relative) {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
}

function ruleBody(css, selector) {
  const start = css.indexOf(selector)
  if (start < 0) throw new Error(`Missing CSS rule: ${selector}`)
  const open = css.indexOf('{', start)
  const close = css.indexOf('}', open)
  if (open < 0 || close < 0) throw new Error(`Malformed CSS rule: ${selector}`)
  return css.slice(open + 1, close)
}

const design = read('../src/design-system.css')
const traffic = read('../src/pages/TrafficAnalysisPage.css')

const gatewayServiceDot = ruleBody(design, 'html[data-product-target="qnap"] .workspace-canvas .gateway-service-state>.status-dot')
if (!gatewayServiceDot.includes('aspect-ratio:1 / 1!important')) throw new Error('QNAP gateway service status dot must remain square')
if (!gatewayServiceDot.includes('flex-shrink:0!important')) throw new Error('QNAP gateway service status dot must not shrink beside long labels')
if (!gatewayServiceDot.includes('flex:0 0 8px!important')) throw new Error('QNAP gateway service status dot must keep its fixed diameter')

for (const accent of ['0', '1', '2']) {
  const policyAccent = ruleBody(design, `html[data-product-target="qnap"] .workspace-canvas .policy-group-nav button.policy-group-nav-accent-${accent}`)
  if (!policyAccent.includes('color:var(--qnap-policy-group-accent-')) throw new Error(`Policy group accent ${accent} must color only the group label foreground`)
}
const activePolicyGroup = ruleBody(design, 'html[data-product-target="qnap"] .workspace-canvas .policy-group-nav button.policy-group-nav-item[aria-current="location"]')
if (!activePolicyGroup.includes('color:var(--ui-text)!important')) throw new Error('Active policy group must override the alternating label accent')

const searchActions = ruleBody(traffic, '.traffic-v3-search-actions button')
if (!searchActions.includes('min-height:var(--ui-control-height,40px)')) throw new Error('Traffic search buttons must use shared control height')
if (!searchActions.includes('font-size:var(--ui-font-control,13px)')) throw new Error('Traffic search buttons must use shared control font size')


const toolbar = ruleBody(design, '.workspace-toolbar')
if (!toolbar.includes('display:none!important')) throw new Error('Desktop workspace toolbar must collapse after page/live badges are removed')
if (!toolbar.includes('height:0!important')) throw new Error('Collapsed desktop workspace toolbar must not reserve vertical space')

const textInput = ruleBody(design, ':where(input:not([type="checkbox"]):not([type="radio"]))')
if (!textInput.includes('padding:0 12px!important')) throw new Error('Text/number inputs must align with shared control horizontal padding')

const connectivityEvidence = ruleBody(design, '.workspace-canvas .connectivity-target .target-details>summary')
if (!connectivityEvidence.includes('text-align:left!important')) throw new Error('Connectivity evidence disclosure must align with the expected-route column')

console.log('UI CSS contracts OK')
