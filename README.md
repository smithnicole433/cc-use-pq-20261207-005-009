# 转诊检测报告安全交换台

两个机构各自运行一套交换台，通过签名密封件和签名回执传递已签发报告。转诊操作员只在本地登记对端机构、公钥及收发许可。发送方可以取出待寄密文，接收方核验受众、来源、许可、病例范围和报告修订链后决定收取、暂存或拒绝。外部传送由宿主或操作员负责，交换台不发起网络请求。演示使用合成病例及临时密钥。

## 运行及组织

项目使用 Node.js 22.23.4、内置 SQLite 和密码模块，依赖锁文件为空依赖。

    npm test
    npm run build
    npm run demo
    node bin/desk.js --help

演示启动两个独立 SQLite 账本，补充报告先抵达时接收方签发暂存回执；重开账本后接收前序，再重审补充报告并签发正式回执。发送侧核对回执后才标记送达。演示同时验证原密文重复来件及两端的审计一致性。

`desk/clinic.js` 导出 `ExchangeDesk`，以数据库路径、机构身份对象和可选毫秒时钟初始化。调用是同步的，宿主应在完成操作后调用 close。命令行可为每一机构生成单独的私有身份文件。identity-new 只向标准输出返回公开机构卡，私有文件以 0600 创建，已有文件不覆盖。正常操作用 --db 与 --identity 指定文件，JSON 请求可用文件路径或短横线读标准输入。Unix 系统上，命令行要求数据库所在目录及私有文件仅限本用户访问。

宿主或操作员必须使用另经核验的渠道交换公钥卡，并确保操作人已经过机构内部授权。库调用者负责为私钥、数据库及 SQLite 附属文件实施访问权限。两端原始报告存放在本地账本中，传输密封并不提供本地磁盘加密。文件至少包含送、收机构标识、送件标识、时间及密文长度等通信元数据。演示和测试的报告类别与内容均为合成示例。

## 许可、签发与送件

标识以 ASCII 字母或数字开始，最多 80 字符，可含字母、数字、点、下划线、连字符。时间为整数 Unix 毫秒。一次成功变更包含业务数据及其审计记录。

| 操作 | 输入和业务结果 |
|---|---|
| card、peer-add、peers | 获取本机构公钥卡，登记或查看对端。卡字段 institution、signPublic、boxPublic，分别为机构标识及两把公钥的规范 Base64 DER SPKI。重复登记同一卡可重试，异钥不能覆盖。 |
| grant-add | id、direction（in 或 out）、peer、referral、subject、purpose（consultation 或 continuity）、starts、ends、allowance（1–100）。两侧分别登记彼此机构以及一致的业务标识和用途。时间区间含起点、不含终点，最长 90 天。许可编号在同一方向内唯一。 |
| issue | report、referral、subject、expectedVersion、content。首次 expectedVersion 为 0，修订必须提供当前版本。content 含 kind（synthetic-lab-summary）、summary，以及可选 note。签发记录包含其完整规范摘要以及前序摘要。病例及转诊不能随修订换绑。 |
| prepare | grantId、report、version、ttlMs。检查发送授权后为一个版本创建限定有效期的密封件，消耗一次许可额度。相同许可及报告版本重复准备返回原送件身份，期限也保持原值。 |
| offer | message。返回原密封件并记录取件次数。同一在途件重试不生成新密文。成功取出不表示对端收到；终态、撤回、暂停或到期时不返回密文。 |
| grant-withdraw | id、direction、reason。停止本地适用的后续授权。发送侧登记撤回及停发在一个事务中完成。 |
| peer-disable | institution、reason。停用对端并停止尚未完结的本地送件；对端记录保留以核验历史回执。 |

发送方停发只约束本地继续取件，已在外传输中的包仍可能依接收端自身许可办理，因此随后可登记核验成功的业务回执，同时保留本地停发原因。接收方已正式收取的报告继续保留原回执和版本历史。两端的额度各自独立，接收侧仅在正式采用新的版本时扣减。

## 接诊方主动提取与版本承诺

除实验室主动寄送外，接诊方可以凭自身已登记的接收许可主动发起提取。整个流程只传递签名文件和既有格式的密封件，交换台仍不发起网络请求：

1. 接诊方 `pull-request` 以本机构私钥签名一份 `referral-pull/1` 请求，含本地接收许可、转诊、病例、用途、报告标识、可选固定版本（缺省为当前最新版）和承诺有效期。请求先在本地登记为 PENDING。
2. 实验室 `pull-respond` 核验请求签名、机构与发送许可范围。可兑现时为指定（或当前）版本生成密封件，**预留一次发送披露额度**，并回签一份 `referral-commitment/1` 承诺，固定报告版本、内容摘要、密封件摘要与有效期；不可兑现时回签 DENIED 并给出可查理由（如 GRANT_LIMIT、UNKNOWN_REPORT、GRANT_WITHDRAWN、COMMITMENT_EXISTS）。
3. 接诊方 `pull-answer` 登记承诺。承诺绑定固定版本：实验室之后签发的补充修订不会替换承诺密封件的内容。
4. 接诊方 `pull-token` 生成签名的 `referral-collect/1` 取件授权，实验室 `pull-fetch` 核验后交回承诺中的同一份密封件，并在首次实际取出时把预留额度转为已用披露。重复取件返回同一密文。
5. 接诊方 `pull-collected` 留存取件事实，再用既有 `receive` 正式收取，回执经 `ack` 回流。请求状态随之在两侧推进到 DELIVERED；前序缺失等情形仍产生 DEFERRED 并可 `retry`。

同一许可的披露额度由 `used` 与 `reserved` 共同约束：已获得可兑现承诺的请求先占用预留，后来的申请不能用掉该承诺所需额度，超出可兑现范围的申请得到带理由的 DENIED，而不会暂停其他仍可独立履行的请求。同一许可、报告与版本只保留一个处于承诺或已取件状态的承诺。接诊方可重复查询已答复请求并在许可内重复取件，也可用 `pull-abandon` 生成 `referral-release/1` 明确放弃尚未取件的承诺；实验室 `pull-release` 确认后停止预留密封件并释放额度。承诺到期由 `expire` 分别在两侧终结，可解释额度去向；已取件并正式收取的事实不会因重新申请而消失。

| 操作 | 输入和业务结果 |
|---|---|
| pull-request、pull-answer | 接诊方发起或登记签名请求与承诺答复。状态为 PENDING、COMMITTED、COLLECTED、DELIVERED，或 DENIED、ABANDONED、EXPIRED、REJECTED 等终局。 |
| pull-respond、pull-fetch、pull-release | 实验室答复请求、核验取件授权交回密封件、确认放弃。答复为带版本与摘要的签名承诺或带理由的拒绝。 |
| pull-token、pull-collected、pull-abandon | 接诊方生成取件授权、登记已取件密封件、放弃未取承诺。 |
| pulls、pull-detail、pull-requests、pull-request-detail | 双方分别查询自己申请或被申请的请求、真正承诺与交付范围，返回签名答复、状态、理由与密封摘要。 |

## 签名密封、接收与回执

JSON 由 exchange/wire.js 规范化，对象键按 UTF-16 字典序，数组保留顺序，标量按 Node JSON 编码。密封件版本 referral-envelope/1，外部含 header、ciphertext、tag、signature。header 含 from、to、message、issued、expires、ephemeral、nonce。临时 X25519 密钥和收件机构 X25519 公钥建立共享秘密，HKDF-SHA256 派生 AES-256-GCM 密钥，头部作为附加认证数据；发送机构以 Ed25519 签名覆盖协议标识和完整头部、密文、认证标签。协议正文包含 grantId、purpose、report；密文上限 64 KiB。签名不符或未登记者产生错误，未核验的正文不成为业务记录。密封件最长七天，到期不再应用。

receive 直接接收密封件对象。接收方使用本地许可办实际收取。前序缺失、许可尚未登记或尚未生效、报文时间前移超过五分钟时保留待重审密文并签发 DEFERRED。接收方为每对端保留至多 1000 个待重审件，第 1001 个没有待重审空间的报文得到明确拒绝。范围不符、到期、许可撤回、超额、报告冲突或对端停用有明确终局。相同发端和送件标识绑定相同密封件；改写报文不能覆写已登记收件。一份已经办理完的相同来件返回原回执。其他许可下重新寄送完全相同的已收报告得到 ALREADY_CURRENT。

retry 以 peer 和 message 重审待处理密文。必须重新判断本地许可、时间和修订依赖。缺少前序时不会越过前序提升当前报告。expire 可按 peer 和 limit 分批处理到期记录，分别返回本地停发标识和应交还对端的已签回执。

回执格式 referral-receipt/1，包含 body 与 signature。body 字段为 from、to、message、packetHash、outcome、reason 和 time，签名覆盖协议和正文。outcome 为 APPLIED、ALREADY_CURRENT、DEFERRED 或 REJECTED。ack 接收回执对象并校验签名、身份、送件摘要和是否确有取件记录。暂存回执可被正式回执接替，原终局不可改写；重复回执返回原结果，较旧的暂存回执也不能将终局退回。

主动提取另有三类签名文件，均以 Ed25519 覆盖协议标识与规范正文，并强制 from/to 机构绑定：`referral-pull/1`（接诊方的提取请求）、`referral-collect/1`（接诊方的取件授权）、`referral-release/1`（接诊方放弃承诺），以及实验室回签的 `referral-commitment/1`（版本承诺或带理由的终结）。承诺正文固定 request、grantId、report、version、报告摘要 digest、送件 message、密封摘要 packetHash 与 expires，使承诺版本和实际交付范围可独立回查。

## 查询与校验

- outgoing 与 incoming 可按 peer 查询，可对送件筛 state 或对收件筛 deferred，limit 默认 100。
- outgoing-detail 按 message、incoming-detail 按 peer 与 message 返回状态及目前的已签回执。
- report 按 peer、report 查询已正式收取的当前版本，可指定 version 核查历史。timeline 按 referral 查询签发版本列表，添加 peer 后查看该对端的本地接收历史。
- referral 以 referral 和 peer 给出该转诊与对端相关的许可、当前报告摘要、发送状态以及主动提取请求，视图只含必要的办理索引及状态。
- audit 支持 after 和 limit 分页。verify 核对审计链、SQLite 引用、送件签名、待重审密封件、回执、报告修订链、提取请求与承诺签名，以及许可的已用 used、预留 reserved 与额度上限。
- SQLite 使用 WAL、外键与同步提交。写事务获取写锁并验证本地办理时钟不倒退。独立单位的数据库绑定既定公钥卡，schema 版本化并在打开时迁移。对历史数据的验证依赖本地可信存储和受保护的备份，摘要链用于查出损坏和可核查的不一致。
