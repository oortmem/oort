# @oortmem/decide-jev

Decides what happens to each new fact: add, update, supersede or skip. It uses a model that returns typed answers with probabilities: Jev, by TypeSafe, or Drex, by Nace.AI.

```sh
npm install @oortmem/decide-jev
```

```ts
import { jevDecider } from '@oortmem/decide-jev';

const decide = jevDecider({ apiKey: process.env.TYPESAFE_API_KEY });
```

With Drex instead (newer than 0.12.0):

```ts
import { drexDecider } from '@oortmem/decide-jev';

const decide = drexDecider({ apiKey: process.env.NACE_API_KEY });
```

Both ask the same questions. `drexDecider` sends them to `https://console.nace.ai` and pins the model to `drex-max-v2.5`. It keeps a turn from a probability of 0.07 (`storeAt`), which was measured for that model; Jev's is 0.5. With another `model` you must give `storeAt` yourself, because a cut-off measured for one model says nothing about the next. Nace.AI answers for a retired model with a newer one: `onModel` is called with the model that says whether a turn is worth keeping, the answer `storeAt` is applied to, so you can see when it is not the one you asked for. When a call fails it throws `DecideError`, with a `kind` (such as `no-credit`) and no text from the response.

Part of [Oort](https://github.com/oortmem/oort), open-source memory for AI agents. See the [main README](https://github.com/oortmem/oort#readme) for how the pieces fit. Apache-2.0.
