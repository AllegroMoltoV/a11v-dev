# 日次巡回の運用

PC が全所有リポジトリを確認し、Pi が継続分だけを読み取る。変更・マージ・配備は PC での個別承認後に行う。Pi に PC の GitHub 資格情報や管理権限を渡さない。

## PC からの同期

1. ルートで `node .agents/skills/weekly-updates/scripts/scan.mjs --monitor` を実行する。標準出力と標準エラーを Git 管理外に分けて保存する。終了値 0、所有一覧と台帳の一致を確認する。保護ルールと設定の詳細には通常の PC 巡回を使う。
2. `node .agents/skills/weekly-updates/scripts/daily.mjs --export CURRENT [INITIAL]` の CURRENT に最新の監視結果を渡す。初回の INITIAL に既知の通知を照合した移行時の監視結果を指定する。省略時は CURRENT が初回の比較元になる。初回に取得できなかった通知は、有効化時に PC で個別確認する。
3. 標準出力の JSON を承認済みの SSH 接続で Pi の `/etc/weekly-updates/input.json` に同期する。転送完了後に所有者 root、グループ weekly-updates、権限 0640 で切り替える。通知本文と異なり、このファイルは非公開の名前や状態を含む。端末に表示せず Git 管理外に置く。
4. 台帳・通知設定・配備記録を更新したら再同期する。通常も週次巡回で同期する。PC の観測から 7 日以上経過すると、Pi は手動配備の証拠を未確認として扱い、同期の遅れを報告する。起点より古い観測を再適用しない。

## Pi の専用環境

- `/opt/weekly-updates/current` 配下に固定版の `bin/node`、`bin/gh` と `scripts/` の daily・scan・delivery・notify・outbox の各 mjs を配置する。専用ユーザー weekly-updates にコードと入力の書き込みを許可しない。サービス用の依存に PR のコードを組み込まない。
- `systemd/weekly-updates.service` と `systemd/weekly-updates.timer` を使う。初回は手動でサービスを実行し、PC の継続 ID・PR・通知・反映先と照合する。照合後にタイマーを有効にする。毎日日本時間 7 時 15 分に起動し、停止中に予定時刻を過ぎた場合は復帰後に実行する。
- GitHub 専用の読み取り資格を systemd の暗号化資格情報 `/etc/weekly-updates/github.cred` で渡す。権限不足を管理者権限で補わない。通知有効状態は PC の照合結果を使う。確認できない項目を 0 件として扱わない。
- Discord 送信は既定で無効。閲覧制限のある送信先と試験送信の承認後、送信待ちを確認してから専用の `discord.cred` とサービスのドロップイン `systemd/discord.conf` を追加する。秘密をコマンド引数やファイルの平文、ログに残さない。

## 状態の確認と復旧

承認済みの接続で `/var/lib/weekly-updates/state.json` の要約を参照する。Pi 上で STATE_DIRECTORY をこのディレクトリに設定し、専用ユーザーで `bin/node scripts/daily.mjs --status` を実行する。PC の記録と source、直近の起動 attempt、最終成功 success、未送信 unsent を比較する。次の予定を過ぎて起動記録がない場合はタイマーとサービスの状態を確認する。

- 新規の Critical・High と重大度上昇、取得障害は日次検知時に送る。更新 PR と反映待ちの変化は基準日から日本時間で 7 日ごとにまとめる。同じ状態が続く間は再通知しない。
- 取得失敗でも直近の正常な項目を維持する。初回は移行時の通知と比較し、マージ履歴を全ページ取得する。以後は対象別に最後の取得成功時点から再開する。
- pending は送信待ち。429 の retryAt 以降の巡回で再試行する。sending のまま中断した項目や uncertain はチャンネルの到達状況を照合する。rejected は資格と送信先を確認する。重複を避けるため、一律再送や状態ファイルの削除を行わない。
- 同居サービスへの影響があれば専用タイマーだけを止め、PC で直接巡回する。復旧時に前回の取得結果と未送信を保存する。
