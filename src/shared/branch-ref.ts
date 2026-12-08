declare const branchRefBrand: unique symbol;

/** A full Git ref name, such as `refs/heads/main` or `refs/pull/42/merge`. */
export type BranchRef = string & { readonly [branchRefBrand]: true };

const BRANCH_HEAD_PREFIX = "refs/heads/";

/** Turns a plain branch name into `refs/heads/<name>` and keeps a full ref as it is. */
export function toBranchRef(branch: string): BranchRef {
	return (
		branch.startsWith("refs/") ? branch : `${BRANCH_HEAD_PREFIX}${branch}`
	) as BranchRef;
}

/** The plain branch name of a `refs/heads/` ref; any other ref stays as it is. */
export function branchName(ref: BranchRef): string {
	return isBranchHead(ref) ? ref.slice(BRANCH_HEAD_PREFIX.length) : ref;
}

/** Whether the ref names a branch, rather than a pull request merge ref or a tag. */
export function isBranchHead(ref: BranchRef): boolean {
	return ref.startsWith(BRANCH_HEAD_PREFIX);
}

/** The ref Azure DevOps builds a pull request's merge commit on. */
export function pullRequestMergeRef(prId: number): BranchRef {
	return `refs/pull/${prId}/merge` as BranchRef;
}
