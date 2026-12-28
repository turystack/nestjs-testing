import { createZodValidationException } from '@turystack/nestjs-server'
import type { z } from 'zod'

/**
 * Lê os `attributes` de `POST /test/runs/{run_id}/tenants` com o schema da
 * factory do projeto. O corpo da rota só sabe que é um objeto; quem conhece a
 * forma é a factory, então a recusa sai daqui como a de qualquer corpo
 * inválido — `400 validation.invalid_payload`, cada problema com o caminho a
 * partir de `attributes` — em vez de um `ZodError` cru que vira 500.
 */
export function parseTestAttributes<TSchema extends z.ZodType>(
	schema: TSchema,
	attributes: unknown,
): z.output<TSchema> {
	const parsed = schema.safeParse(attributes)

	if (parsed.success) {
		return parsed.data
	}

	throw createZodValidationException({
		issues: parsed.error.issues.map((issue) => ({
			...issue,
			path: [
				'attributes',
				...issue.path,
			],
		})),
	})
}
