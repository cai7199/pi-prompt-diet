/**
 * tail.ts — pi 给工具描述追加的「Codemode: …」尾注
 *
 * 为什么单独一个文件：两处都要认这段尾巴，而且必须认成同一段文字。
 *   - `apply.ts`：整段替换描述时把它接回去（丢了模型就不知道这些工具还能从脚本里调）；
 *   - `surfaces.ts`：进基线之前把它切掉——尾巴取决于**这次运行声明了哪些工具**，
 *     不是上游文案。不切的话，同一个工具在「带 codemode」与「不带 codemode」两种会话里
 *     基线值不一样，漂移日志每次翻面都记一条，`baselineRefresh: update` 还会来回改写基线与配置。
 *
 * 返回 `""` 表示没有尾巴，`null` 表示看着像调用提示但认不出切点（调用方必须整段保留）。
 */
export function codemodeTail(description: string): string | null {
	const match = /(?:^|\r?\n\r?\n)Codemode: `tools\.[\w$]+\(args\)` resolves to [\s\S]+\.$/.exec(description);
	if (match) return match.index === 0 ? "\n\n" + match[0] : match[0];
	// Future variants may change whitespace or wording. Recognizable call
	// hints with no proven split point must survive a whole-description edit.
	if (/codemode\s*:|codemode[^\n]*`?tools\.[\w$]+\s*\(/i.test(description)) return null;
	return "";
}

/** 去掉尾注后的描述本体。认不出切点时原样返回（宁可不裁，也不猜着切）。 */
export function withoutCodemodeTail(description: string): string {
	const tail = codemodeTail(description);
	if (tail === null || tail === "") return description;
	return description.slice(0, description.length - tail.length);
}
