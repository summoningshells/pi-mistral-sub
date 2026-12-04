# pi-mistral-sub

[Oh My Pi](https://omp.sh) plugin for using Mistral models through a Mistral Vibe subscription.
<img width="1496" height="1007" alt="image" src="https://github.com/user-attachments/assets/066a6358-a8ee-4f42-a1f4-efa6e4b2dbe1" />

## Install

```bash
omp plugin install github:summoningshells/pi-mistral-sub
```

For local development or a one-off run:

```bash
# Link a local clone for development
omp plugin link /path/to/pi-mistral-sub

# Or load once without installing
omp -e ./src/index.ts
```

## Usage

Sign in with your Mistral Vibe account:

```bash
omp login mistral-vibe
```

Run with a `mistral-vibe/*` model:

```bash
omp --model mistral-vibe/mistral-vibe-cli-latest
```

Inside an active session, use `/login mistral-vibe` and `/model`.

## Notes

- Registers an isolated `mistral-vibe` provider via Mistral Console's PKCE browser flow and discovers runnable Vibe plan models from `/v1/model-catalog?surface=vibe-code`.
- Does not read `MISTRAL_API_KEY`, so requests won't fall back to pay-as-you-go billing.
- Sends the Vibe CLI `User-Agent` and request `metadata` required for Vibe Code quota billing. Bump `VIBE_USER_AGENT` in `src/index.ts` when [mistral-vibe](https://github.com/mistralai/mistral-vibe) releases.

## Development

```bash
bun test
```

## License

MIT
