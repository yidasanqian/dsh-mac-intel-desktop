# 从上游 Release 里选出最新的、本仓库尚未构建的 dsh-v* tag；没有则无输出。
#
# 输入（--argjson）：
#   upstream  上游 dsh-v* tag，保持 Release API 顺序（新 → 旧）
#   built     本仓库已发布的 Release tag
#
# 不能只判断上游最新一版：上游在两个同步周期之间连发多版时，最新版会先被构建，
# 较早那版若只按「最新版是否已发布」判断就会被永久跳过（0.4.0-rc.2 即如此）。
# 回看范围截至本仓库最早发布过的版本（含），更早的上游 Release 是仓库建立前的历史。
def intel: "intel-v" + .[5:];

($upstream
 | to_entries
 | map(select(.value as $v | ($built | index($v | intel)) != null))
 | last | .key) as $floor
| if $floor == null then
    # 本地还没有对应 Release：退回只取上游最新一版
    ($upstream[0] // empty)
  else
    ($upstream[0:($floor + 1)]
     | map(select(. as $v | ($built | index($v | intel)) == null))
     | .[0] // empty)
  end
