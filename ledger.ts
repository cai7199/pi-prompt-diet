/**
 * prompt-diet · ledger — agentDir 下的文件账本（原子写、基线锁、漂移封顶）
 *
 * 从 index.ts 拆出的职责单元：
 *   writeFileAtomic  同目录 tmp→rename 的原子写（共享 agentDir 下父/子进程并发读的半截保护）
 *   withBaselineLock staging 锁（各进程持锁合并基线键，崩溃的 owner 可安全清理）
 *   capDriftLog      漂移日志封顶（超额只保留最后 DRIFT_MAX_LINES 行）
 *
 * 本模块不 import `../lib`（整目录要能单独拷出去加载）；只依赖 node 内建。
 * index.ts 经静态 import 取用，并 `export *` 保住这些名字（测试不解构它们，但导出面不变）。
 */
import { readFileSync, writeFileSync, existsSync, renameSync, unlinkSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";

/** 漂移日志的封顶行数：超额时只保留最后这么多行（历史核对证据，不做 TTL 过期）。 */
export const DRIFT_MAX_LINES = 500;

/** 原子写：先写同目录 tmp 再 rename 覆盖。裸 writeFileSync 是"先截断再写"，
 *  共享 agentDir 下父会话与 subagent 同时读时，另一端可能读到半截 JSON。
 *  而读侧的 loadBaseline / readReport 都把解析失败吞成"没有"——半截就会被当成"基线不存在"。 */
export function writeFileAtomic(file: string, data: string): void {
	const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
	try {
		writeFileSync(tmp, data);
		renameSync(tmp, file);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			/* tmp 可能压根没建出来 */
		}
		throw error;
	}
}

/** Publish a populated directory so a crashed owner can be removed safely. */
export async function withBaselineLock<T>(file: string, update: () => T): Promise<T> {
	const lock = `${file}.lock`;
	const owner = `${process.pid}-${randomUUID()}`;
	const staging = `${lock}.${owner}`;
	mkdirSync(staging);
	try {
		writeFileSync(join(staging, owner), "");
		const expires = Date.now() + 2500;
		while (true) {
			try {
				renameSync(staging, lock);
				break;
			} catch (error) {
				if (!existsSync(lock) && !["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
					throw error;
				}
				try {
					const owners = readdirSync(lock);
					if (owners.length === 1) {
						const pid = Number(/^(\d+)-/.exec(owners[0])?.[1]);
						if (Number.isSafeInteger(pid) && pid > 0) {
							try {
								process.kill(pid, 0);
							} catch (check) {
								if ((check as NodeJS.ErrnoException).code === "ESRCH") unlinkSync(join(lock, owners[0]));
							}
						}
					}
					// A replacement lock always contains its own owner file.
					try { rmdirSync(lock); } catch { /* occupied or removed */ }
				} catch { /* owner finished between the filesystem calls */ }
				if (Date.now() >= expires) throw error;
				await delay(12);
			}
		}
		try {
			return update();
		} finally {
			unlinkSync(join(lock, owner));
			try { rmdirSync(lock); } catch { /* another owner took the lock */ }
		}
	} finally {
		// Only present if acquisition failed.
		if (existsSync(staging)) {
			try { unlinkSync(join(staging, owner)); } catch { /* owner file was not created */ }
			rmdirSync(staging);
		}
	}
}

/** 漂移日志封顶：追加后整份 readFileSync 一次，行数超过 maxLines 就只留最后 maxLines 行
 *  并原子重写（writeFileAtomic，同目录 tmp→rename）。
 *  一次全量读即可，不在每次 append 时逐行重读。
 *  双进程并发读场景下重写走 rename，避免读方看到半截。 */
export function capDriftLog(file: string, maxLines: number = DRIFT_MAX_LINES): void {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return; // 文件不存在（首次写入前）或读失败：无封顶可做
	}
	const lines = text.split("\n").filter((line) => line.length > 0);
	if (lines.length <= maxLines) return;
	writeFileAtomic(file, `${lines.slice(-maxLines).join("\n")}\n`);
}
