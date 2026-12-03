// Orca renders the same Tulsa views with native components in this fallback panel.
import * as native from 'orca'
import { jsx } from 'orca/jsx-runtime'
import { configureRenderer } from './panel-renderer'

configureRenderer(native, (component, props) => {
  if (component === 'Surface') return jsx(native.Stack, { children: props.children })
  return jsx(typeof component === 'string' ? native[component] : component, props)
})

export { default, setup } from './panel-view'
