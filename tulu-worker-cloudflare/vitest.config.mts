import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
	test: {
		poolOptions: {
			workers: {
				wrangler: { configPath: './wrangler.jsonc' },
				miniflare: { bindings: { AUTH_SECRET: 'test-secret', AUDIO_MAX_TOTAL_BYTES: '6000' } },
			},
		},
	},
});
