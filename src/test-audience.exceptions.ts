import {
	BadRequestError,
	ConflictError,
	ForbiddenError,
	InternalServerError,
	NotFoundError,
} from '@turystack/exceptions'

import type { TestSweepReport } from '@/test-audience.types.js'

/*
 * Each class carries the stable code `testing.<name>` and a fixed message,
 * keeping its category's status. `AppErrorTransform` answers them as
 * `{ status_code, code, message }`; nothing the caller sent is echoed back.
 */

/** 404: the run does not exist — never opened, or already cleaned up. */
export class TestRunNotFoundException extends NotFoundError {
	static readonly code = 'testing.run_not_found'

	constructor(message = 'Test run not found.') {
		super(message, undefined, TestRunNotFoundException.code)
	}
}

/** 404: the table is not one the seed can write (no repository registered). */
export class TestTableNotSeedableException extends NotFoundError {
	static readonly code = 'testing.table_not_seedable'

	constructor(message = 'Table not seedable.') {
		super(message, undefined, TestTableNotSeedableException.code)
	}
}

/** 404: the project registered no `operatorFactory`, so no run is handed an operator. */
export class TestOperatorsNotOfferedException extends NotFoundError {
	static readonly code = 'testing.operators_not_offered'

	constructor(message = 'Test operators not offered.') {
		super(message, undefined, TestOperatorsNotOfferedException.code)
	}
}

/**
 * 400: an operator was asked with `keys`, but the project's `operatorFactory`
 * declares no permission catalogue to check them against, so it hands no
 * narrowed operator.
 */
export class TestOperatorKeysNotOfferedException extends BadRequestError {
	static readonly code = 'testing.operator_keys_not_offered'

	constructor(message = 'Narrowed test operators not offered.') {
		super(message, undefined, TestOperatorKeysNotOfferedException.code)
	}
}

/** 400: a key the operator was asked to hold is not in the product's permission catalogue. */
export class TestOperatorKeyUnknownException extends BadRequestError {
	static readonly code = 'testing.operator_key_unknown'

	constructor(message = 'Unknown permission key.') {
		super(message, undefined, TestOperatorKeyUnknownException.code)
	}
}

/**
 * 400: a key the operator was asked to hold is in the catalogue but not one a
 * platform role may hold — a key of a customer's audience.
 */
export class TestOperatorKeyOutsidePlatformException extends BadRequestError {
	static readonly code = 'testing.operator_key_outside_platform'

	constructor(message = 'Permission key outside the platform audience.') {
		super(message, undefined, TestOperatorKeyOutsidePlatformException.code)
	}
}

/**
 * 409: the label names an operator the run already holds with other keys —
 * the same label is the same person, and a person holds one role in the
 * platform. Ask under another label for other keys.
 */
export class TestOperatorKeysConflictException extends ConflictError {
	static readonly code = 'testing.operator_keys_conflict'

	constructor(message = 'The operator already holds other keys.') {
		super(message, undefined, TestOperatorKeysConflictException.code)
	}
}

/**
 * 404: nenhuma factory do projeto tem o nome pedido — ou o stage é `prd`,
 * onde nenhuma roda.
 */
export class TestFactoryUnknownException extends NotFoundError {
	static readonly code = 'testing.factory_unknown'

	constructor(message = 'Unknown test factory.') {
		super(message, undefined, TestFactoryUnknownException.code)
	}
}

/**
 * 403: a request names a run it does not prove — no key, a wrong one, or a run
 * that is not open. Let through, what a test writes would be real data.
 */
export class TestRunNotProvenException extends ForbiddenError {
	static readonly code = 'testing.run_not_proven'

	constructor(message = 'Test run not proven.') {
		super(message, undefined, TestRunNotProvenException.code)
	}
}

/**
 * 403: the request reaches outside the run — a row of a tenant the run did not
 * create, an address outside the test domain, or (in `prd`) a table no tenant
 * owns.
 */
export class TestOutOfRunScopeException extends ForbiddenError {
	static readonly code = 'testing.out_of_run_scope'

	constructor(message = 'Outside the test run.') {
		super(message, undefined, TestOutOfRunScopeException.code)
	}
}

/**
 * 409: a write of the run reaches a shared scenario it froze — its tenant,
 * or one of its people acting. A shared scenario is read by many files side
 * by side; a test that writes creates its own tenant.
 */
export class TestFrozenScenarioException extends ConflictError {
	static readonly code = 'testing.frozen_scenario'

	constructor(
		message = 'A shared scenario of the run is read-only: a test that writes creates its own tenant.',
	) {
		super(message, undefined, TestFrozenScenarioException.code)
	}
}

/**
 * 500: the sweep ran to the end but left something for the next one — a run
 * whose cleanup threw or whose ledger a failing provider kept, orphans whose
 * purge threw, a provider whose sweep failed. The body is the sweep's report
 * (`TestSweepReport`) beside the code, so the scheduled job fails and says
 * what is left; the failures themselves are in the API's log.
 */
export class TestSweepIncompleteException extends InternalServerError {
	static readonly code = 'testing.sweep_incomplete'

	constructor(report: TestSweepReport, message = 'Sweep incomplete.') {
		super(message, report, TestSweepIncompleteException.code)
	}
}
