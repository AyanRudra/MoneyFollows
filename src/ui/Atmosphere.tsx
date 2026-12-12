// The light behind first-run screens (Welcome, Setup): the living field in its own colours. Place it
// first inside a `relative isolate` wrapper, so it sits under the content.

import { Field } from './fx/Field';

export function Atmosphere() {
  return <Field scene="welcome" />;
}
