// The HTML panel maps Orca's generated JSX imports here. The native entry uses Orca's runtime.
import { renderComponent, type Component, type Props } from './panel-renderer'

export function jsx(component: Component, props: Props, key?: string | number): unknown {
  const result = renderComponent(component, props)
  if (key !== undefined && result instanceof HTMLElement) result.dataset.key = String(key)
  return result
}

export const jsxs = jsx
