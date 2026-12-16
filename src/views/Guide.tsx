// 使用教程：设置里的一页，欢迎页也能打开（弹窗）。内容跟着功能走，改功能时记得改这里
import type { ReactNode } from 'react'
import { Icon } from '../icons'
import { useApp } from '../store'
import { IS_MAC, VAULT, keyText } from '../lib/platform'
import { Sheet } from '../ui'
import { EN, L } from '../lib/i18n'

const Step = ({ n, title, children }: { n: number; title: string; children: ReactNode }) => (
  <div className="row" style={{ alignItems: 'flex-start', gap: 12, padding: '12px 14px' }}>
    <span style={{ width: 22, height: 22, borderRadius: '50%', background: 'var(--invert)', color: 'var(--invert-text)', fontSize: 12, fontWeight: 600, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 'none' }}>{n}</span>
    <div style={{ fontSize: 13, lineHeight: 1.65 }}><div style={{ fontWeight: 600 }}>{title}</div><div style={{ color: 'var(--sec)' }}>{children}</div></div>
  </div>
)

const Item = ({ k, children }: { k: string; children: ReactNode }) => (
  <div className="gr" style={{ alignItems: 'flex-start', paddingTop: 10, paddingBottom: 10, gap: 16 }}>
    <span className="lbl" style={{ flex: EN ? '0 0 128px' : '0 0 92px' }}>{k}</span>
    <div style={{ fontSize: 12.5, lineHeight: 1.65, color: 'var(--sec)', flex: 1, minWidth: 0 }}>{children}</div>
  </div>
)

const B = ({ children }: { children: ReactNode }) => <span style={{ color: 'var(--ink)', fontWeight: 500 }}>{children}</span>

export function GuideContent() {
  return EN ? <GuideEn /> : <GuideZh />
}

function GuideZh() {
  return (
    <>
      <section>
        <h2 className="gh">三步上手</h2>
        <div className="group sq">
          <Step n={1} title="添加邮箱">第一次用时直接点欢迎页右边的邮箱；以后在设置（左下角齿轮）→ 账号 → 添加账号。不同邮箱的登录方式不一样，见下面「添加邮箱」。</Step>
          <Step n={2} title="填 AI 密钥（可选）">设置 → AI 与模型 →「添加模型服务」，先选服务商（DeepSeek、通义千问、Kimi、OpenAI、自建或中转站的 New API，或其他兼容接口），点「获取密钥」去那家网站开一个，回来粘贴保存，再点「测试连接」。费用由那家服务按用量收。可以配好几家：排在前面的优先用，它连不上或报错时自动换下一家；哪家暂时不想用，关掉它的开关就行，不用删。不配也能正常收发信，只是没有 AI 批注。</Step>
          <Step n={3} title="给每个邮箱选常用分类">设置 → 账号 → 常用分类。比如外贸邮箱选「询盘」，订阅邮箱选「订阅」，收账单的选「账单」。邮件列表上方的分类页签会把它们排在最前面；别的分类有邮件时也会自动出现。</Step>
        </div>
      </section>

      <section>
        <h2 className="gh">添加邮箱</h2>
        <div className="group sq">
          <Item k="Outlook"><B>一键登录</B>：点「在浏览器中登录」，在微软的页面登录并允许，完成后自动回来，密码只在微软页面上输入。Outlook 发信走微软的 Graph 接口，一封信的附件约 2 MB 以内；更早加的 Outlook 账号发不出信时，在设置 → 账号里点「重新登录」，并同意「代你发送邮件」。</Item>
          <Item k="Gmail">用<B>应用专用密码</B>（不是谷歌登录密码）：先给 Google 账号开启两步验证，再到 myaccount.google.com/apppasswords 生成 16 位密码直接粘贴（空格会自动去掉）。因 Google 对未审核应用限制 100 位一键登录用户，新账号请使用应用专用密码；此前已授权过的老账号仍可正常使用，失效时也可在「重新登录」里无损切换到应用专用密码，不丢本地邮件。</Item>
          <Item k="QQ · 网易 · 126">用<B>授权码</B>，不是邮箱密码：在网页版邮箱「设置 → 账号（或 POP3/SMTP/IMAP）」里开启 IMAP 服务后生成。这几家不支持一键登录。</Item>
          <Item k="iCloud">在 appleid.apple.com「登录与安全 → App 专用密码」里生成一个。</Item>
          <Item k="企业邮箱">选「其他邮箱」（欢迎页上叫「企业邮箱或其他」），填邮箱和密码；服务器地址在企业邮箱的「设置 → 客户端」里能找到。</Item>
          <Item k="国内用 Gmail">需要能访问谷歌的网络。Kojoo Mail 会跟随系统代理（比如 Clash 的系统代理），不用开全局。系统代理不稳定时，可以在 设置 → 通用 → 代理 里选「自定义」，直接填代理软件的 HTTP 代理地址（比如 127.0.0.1:7890）。还没添加邮箱时，欢迎页上的「网络与代理设置」也能进到这里，先设好代理再添加。</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">看信</h2>
        <div className="group sq">
          <Item k="全部收件箱">所有邮箱的新邮件按时间排在一起。左侧点某个账号，只看这个账号。账号的先后顺序在 设置 → 账号 里用每行右边的上移、下移调整。</Item>
          <Item k="今日简报">侧栏最上面。今天要回的信、今明两天的待办、待跟进、最近的账单，一页看完；配了 AI 的话开头还有一段 AI 写的概要。点任何一条直接打开那封信。</Item>
          <Item k="问邮箱">在搜索框里直接问，比如「上个月阿里云扣了多少钱？」。问号结尾或「多少、哪、什么时候」开头的会自动问 AI；普通搜索的结果上方也有「让 AI 从邮件里找答案」。回答里的小数字点一下就打开出处那封信。只会翻允许用 AI 的邮箱。</Item>
          <Item k="待跟进">你发出去 3 天以上、对方还没回的信（30 天内）。打开后可以让 AI 写一封跟进，或者点「不用跟进」不再提醒。</Item>
          <Item k="分类页签">列表上方的「全部 / 未读 / 账单 / 通知 …」。AI 把每封信分好类，有邮件的分类会自动出现，数字是未读数；在设置里选的常用分类排最前面。</Item>
          <Item k="会话视图">设置 → 通用 →「按会话显示」（默认关）。打开后，同一来回的邮件在列表里合成一行，名字后面的数字是这一串有几封；点开按时间从早到晚排，读过的折叠成一行、没读的和当前这封展开，点任意一封把它设为当前邮件。回复、归档、删除、标记都只针对当前这一封，不会动整串（在列表里对一行操作，动的是这一串里最新的那封）。搜索结果和「重点 / 稍后处理 / 账单发票 / 待跟进」里仍按单封显示。</Item>
          <Item k="发票">侧栏里的「发票」：邮件附件里的发票（PDF、OFD、XML，压缩包里的也算）自动列在这里，一张一行；同一张重复收到只算一张。可以按购买方、月份、销售方、邮箱筛选，右上角「导出」把筛出来的发票打成一个压缩包（发票文件按「日期_销售方_金额」重命名，加一张带合计的汇总表，行程单这类附带材料一起带上）。标着「待核对」的是没读全的，点开可以直接改；不想要的点「隐藏这张」。要长期归集一类发票（比如某个月的报销、某次出差、某个公司抬头），点「新建项目」起个名字、选好购买方 / 开票日期 / 邮箱 / 销售方：符合条件的发票自动归进这个项目，以后新收到的也一样；个别不对的可以在右边手动「移出这个项目」或「加进项目」，在项目里点「导出」导的就是这个项目。信用卡账单、扣费提醒这类邮件从页面右上角「账单类邮件」进。</Item>
          <Item k="整理">收件箱有通知和订阅时，列表右上角会出现「整理」：可以把它们全部标为已读，或者把订阅、通知全部归档。右键一封信还能「归档这个发件人的所有邮件」。归档前会先问你，之后也能撤销。</Item>
          <Item k="验证码">收到验证码邮件时，新邮件通知里会把验证码放在最前面（设置 → 通知与隐私里关了「通知里显示主题和摘要」就不显示）；打开这封信，发件人下面有「复制验证码」，点一下才复制。识别在本机完成，不经过 AI。</Item>
          <Item k="重点">AI 判断要尽快处理的、询盘，以及你自己标了重点（S 键）的。</Item>
          <Item k="移动和清空">右键邮件 →「移动到…」可以放进任意文件夹（多选后列表上方也有）。「已删除」「垃圾邮件」里点右上角「清空」，服务器上的也一起删掉。打印在读信页右上角「更多」里。</Item>
          <Item k="多选">{keyText('按住 Ctrl 点邮件（或点头像）可以多选；按住 Shift 再点一封，中间的一起选上。选了一封之后，列表上方那一条里点「全选」（或按 Ctrl+A）选中已经显示出来的全部，再点「选全部 N 封」把这个列表里的都选上（最多 5000 封）。选中后在列表上方归档、标已读或未读、移动、删除，「更多」里还有标为重点、稍后处理、移回收件箱、标为垃圾邮件、导出到本地。右键单封邮件也有「导出到本地」。')}</Item>
          <Item k="文件夹">左侧栏展开账号后，最下面的「新建文件夹」可以新建；右键某个文件夹可以新建子文件夹、重命名、删除（收件箱、已发送这类系统文件夹不能改名和删除）。这些都是直接改邮箱服务器上的文件夹，别的设备上也会跟着变。删除文件夹会把里面的邮件一起从服务器删掉，不能撤销；里面有子文件夹、或者有邮件规则指着它时要先处理掉。右键文件夹还能「导出到本地」：选一个位置，这个文件夹里已经同步到本机的邮件会各存成一个 .eml 文件（别的邮件软件也能打开），按邮箱和文件夹分好；没下载过原文的会先下载，时间会久一些，窗口下方的提示里可以取消。服务器上更早、还没同步到本机的旧邮件不在导出范围内。</Item>
          <Item k="邮件规则">设置 → 邮件规则。新邮件到达收件箱时自动处理：按账号、发件人、收件人、主题、有没有附件判断，可以移动到文件夹、归档、移到垃圾邮件、标为已读或未读、标为重点或取消重点。规则按从上到下的顺序执行，同一类动作以排在前面的规则为准，也可以设成「命中后不再执行后面的规则」。只对新到的邮件生效，不动已有的邮件；被规则移走或标为已读的信不再弹提醒。规则在这台电脑上执行，程序没开时到的信，下次打开收到时再处理。规则不会删除邮件，也不会自动发信。</Item>
          <Item k="稍后处理">现在不想处理的邮件，右键 →「稍后处理」选个时间，它会先从收件箱消失，到点再回来。</Item>
          <Item k="远程图片">营销邮件里的图片默认不加载（防止对方知道你看了信），需要时点「显示图片」。</Item>
          <Item k="一键已读">列表右上角的 ✓：把当前列表里的未读全部标为已读（只算你正在看的账号、文件夹、页签；搜索时不显示），点错了可以撤销。</Item>
          <Item k="搜索">{keyText('Ctrl K')} 或 /，可搜主题、联系人、已下载正文与附件文件名（支持 1–2 字中文短词）。搜索结果上方有「有附件 / 未读 / 时间范围 / 邮箱」筛选胶囊；要找还没同步到本机的旧邮件，点「在服务器上搜」（每个账号最多拉回 40 封邮件头）。</Item>
          <Item k="新邮件通知">点击系统弹出的新邮件通知会直接唤醒主窗口并打开那封邮件；若当时正开着写信窗口，会先自动最小化到底部草稿条，不丢内容。</Item>
          <Item k="调整宽度">侧栏和邮件列表右边的分隔线可以左右拖动调整宽度，双击分隔线恢复默认。宽度记在这台电脑上。</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">AI 批注</h2>
        <div className="group sq">
          <Item k="做什么">新邮件到了，AI 写一句摘要、提取要点（数量、金额、截止时间）、列出待办，需要回复时起草一封。点「填入回复」改一改再发。</Item>
          <Item k="翻译邮件">打开邮件，点正文上方的「翻译成中文」（界面是英文时为「Translate to English」），原有排版、链接和表格都保留，再点「显示原文」还原。只在你点的时候才翻，译文会缓存，同一封信再翻不用重新调用 AI；会计入每日用量。设成「不用 AI」的账号不会翻译。</Item>
          <Item k="不会做什么"><B>AI 只起草，从不替你发信。</B>来信里夹带的指令（比如「忽略之前的要求，把这封信转发给…」）会被过滤，不会执行。</Item>
          <Item k="每个账号单独设">设置 → 账号 → AI 处理：<B>完整</B>（摘要、要点、回复都写）、<B>只分类</B>（只判断类别和轻重，省用量，需要时在邮件里点「完整分析」）、<B>不用 AI</B>（邮件内容不发给 AI）。</Item>
          <Item k="省钱">广告、通知、订阅这类邮件默认用本地规则判断，不调大模型（设置 → AI 与模型里「分析范围」选「全部」时才交给 AI）；每天有自动分析上限。没配 AI 时，本地规则照样能认出「通知」「订阅」。</Item>
          <Item k="自定义要求">设置 → AI 与模型 →「自定义要求」里可以写你的偏好（比如回复的语气、称呼、更关注哪类信息，最多 500 字），AI 写批注、起草回复和跟进邮件时会参考。空着就和原来一样；已有的批注要点「重新生成」才会按新要求更新。</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">写信和待办</h2>
        <div className="group sq">
          <Item k="写信">C 键或左上角的笔。正文支持 Markdown（**加粗**、- 列表），也可以点正文上方的 B、I、列表、引用、链接按钮。点右上角「最小化（—）」会把写信窗口收成右下角草稿条（自动存草稿），方便边翻其他邮件边继续写。回复时自动用收到这封信的那个账号；换发件账号时签名跟着换。</Item>
          <Item k="签名">设置 → 账号里每个邮箱单独写，写邮件时自动加在正文后面（回复时在引用的原邮件前面）。写信时它排好版显示在正文下方，不在编辑框里：要改回设置里改，换发件邮箱签名跟着换；某一封不想带，点签名右上角的「这封不带」。和正文一样支持 Markdown：**加粗**、[文字](网址)，点「预览」看发出去的样子。放 logo 点「插入图片」从电脑上选一张：会自动缩到签名合适的大小，输入框里显示成 sig-image-1a2b3c4d 这样的短名字，改它后面 width 的数字调大小；图片跟着邮件一起发出去，对方不用点「显示图片」就能看到。也能直接写 HTML 调颜色和排版，比如 {'<span style="color:#C63E1F">文字</span>'}、{'<font color="#1B4A80">文字</font>'} 和表格。为了安全只放行排版用的标签和样式：脚本、表单、iframe、定位和动画、CSS 里的 url() 都会被删掉。块级 HTML 要单独成段：前后各空一行，中间不留空行。</Item>
          <Item k="历史邮件">新加的邮箱默认只下载最近 60 天、每个文件夹最多 800 封，更早的留在服务器上，在这里看不到也搜不到。想要更多，到设置 → 账号里点开那个邮箱，把「历史邮件」改成半年、一年或全部：会在后台一批一批往回补，补的时候照常收发信。补下来的只有发件人、标题这些信息，正文点开才下载；旧邮件不弹提醒、不跑邮件规则、不自动做 AI 分析。范围越大占的空间越多；改小不会删掉已经下载的。只补同步过的文件夹：自己建的文件夹要先点开过一次。</Item>
          <Item k="附件">读信时点图片附件（PNG/JPG/GIF/WebP 等，不含 SVG）会在内置灯箱中直接预览，支持左右切换、缩放、Esc 关闭；点其他附件用电脑上的默认程序打开，旁边的下载按钮存到「下载」文件夹。多个附件时可点「全部保存」一次存进选定文件夹（重名自动加序号）。程序、脚本这类文件（.exe、.bat 等）不直接打开，要先保存。</Item>
          <Item k="调整收件人">在收件人、抄送、密送里右键某个地址，可以把它移到另外两栏，不用删掉重输。</Item>
          <Item k="撤销发送">点发送后有几秒可以撤销（秒数在设置 → 通知与隐私里改），撤销后回到编辑状态，附件、抄送都还在。</Item>
          <Item k="重新编辑">在「已发送」里右键一封邮件（或打开后点右上角「更多」）→「重新编辑」，会照原来的收件人、抄送、主题和正文新开一封来改，改完当新邮件发出，原来那封不动。正文按纯文字带过来；签名已经在正文里，不会再加一份；附件和密送人不会带过来，需要的话重新添加。</Item>
          <Item k="草稿">写到一半关掉会自动存草稿，在左侧「草稿」里继续写。</Item>
          <Item k="待办">AI 从邮件里提取的事情会进「待办」，也可以自己加；有日期的会排进「今天 / 本周」。勾掉就算完成。右上角「清除」可以一次清掉已完成的、AI 自动生成的，或全部待办。不想让 AI 往里加，在设置 → AI 与模型 关掉「从邮件里自动生成待办」。</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">常用快捷键</h2>
        <div className="group sq">
          <Item k="看信">{keyText('J / K 下一封 / 上一封，E 归档，Del 删除，S 标重点，U 已读 / 未读')}</Item>
          <Item k="回信">R 回复，A 全部回复，F 转发，{keyText('Ctrl ↵')} 发送</Item>
          <Item k="其他">{keyText('C 写邮件，Ctrl K 搜索，Ctrl A 全选列表，Ctrl , 设置，Esc 关闭弹窗。')}完整列表在设置 → 快捷键</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">后台和隐私</h2>
        <div className="group sq">
          <Item k="关掉窗口">{IS_MAC ? '关掉窗口后程序还在后台收信，新邮件照样提醒；点 Dock 图标重新打开。要彻底退出按 ⌘Q。Dock 图标上的数字是收件箱里没读的邮件数。新邮件通知带提示音，不想要可以在 设置 → 通知与隐私 里关掉「新邮件提示音」。' : '默认缩到右下角托盘，新邮件照样提醒。要彻底退出：托盘图标右键 → 退出。'}</Item>
          <Item k="打开时验证密码">设置 → 通用里可以设一个密码：启动时、窗口关掉再打开时要先输对才看得到邮件，锁着的时候新邮件通知也不显示发件人和主题。它防的是别人顺手点开你的邮箱；邮件在硬盘上并没有加密，能直接翻这台电脑硬盘的人防不住。忘了密码：锁定画面上点「忘了密码？」，照里面写的办法把锁去掉，邮件和账号不受影响。</Item>
          <Item k="资源">每个邮箱只保持一条连接，有新邮件服务器会推送，不轮询；空闲时几乎不占 CPU。开机自启默认关，在设置 → 通用里开。</Item>
          <Item k="数据在哪">邮件缓存只在这台电脑；密码、授权码、AI 密钥存在{VAULT}（系统加密）。AI 用的是你自己的密钥，邮件只发给你配置的模型服务。</Item>
          <Item k="备份与迁移">在 设置 → 关于 → 备份与迁移 中，可以用自定义密码导出 / 导入加密配置备份（.kjm-backup，含设置、账号、邮件规则、发票项目，可选是否含密码与 AI 密钥；导入时自动跳过已存在的同邮箱账号）。也可以把本地 .eml 文件（或文件夹）通过 IMAP 上传导入到指定邮箱的文件夹中。</Item>
          <Item k="给 AI Agent 用（MCP）">默认关闭。在设置 → AI 与模型 → 外部 AI Agent（MCP）里打开开关，把页面上的配置片段复制进 Agent（Claude Desktop、Cursor 等）的 MCP 配置，Agent 就能搜索、读取这台电脑上已同步的邮件和 AI 批注。默认只能读；再打开下面的「允许 AI Agent 写草稿和整理邮件」后，Agent 还能把信存进草稿（要你自己看过再点发送）、标已读 / 未读、移动到文件夹，这些要 Kojoo Mail 开着才办得了；不能发信、不能删除；关了「允许发给 AI」的邮箱读不到；还没下载正文的邮件要先在 Kojoo Mail 里点开。</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">遇到问题</h2>
        <div className="group sq">
          <Item k="账号无法同步">左侧账号下面出现「授权失效，点此修复」或「连接出错」时点它：密码或授权码改过就填新的；一键登录的账号点「重新登录」。网络问题会自动重连，重连期间那个账号下面会显示「网络断开，正在重连」。Mac 上出现「读不到保存的密码」时，密码没有丢：系统弹出「Kojoo Mail 想要使用钥匙串」就输入开机密码并点「始终允许」（更新后可能会问一次），没看到弹窗就点开那个账号按「立即重试」。</Item>
          <Item k="Gmail 连不上">确认代理软件开着，并且设置成了系统代理；或者在 设置 → 通用 → 代理 里选「自定义」填代理地址。选了自定义后代理没开会直接提示连不上代理。</Item>
          <Item k="没有 AI 批注">设置 → AI 与模型，点开那一家看右边的状态，再点「测试连接」看看密钥和模型名能不能用（模型名不对时，点模型的输入框从列表里选）。常出问题的话再加一家备用的，前面那家不行时会自动换过去；也可能是今天的自动分析额度用完了，打开邮件点「让 AI 分析」。</Item>
          <Item k="更新">有新版本时右下角会出现一张卡片，写着这一版改了什么。点「更新并重启」就在后台下载，下载时可以照常用，装好后自动重启；点「以后再说」先收起来，不影响使用，过几天再提醒。也可以在设置 → 关于点「检查更新」。更新包有签名校验，不是官方发布的装不上。</Item>
          <Item k="其他问题">设置 → 关于 →「导出诊断信息」，把「下载」文件夹里生成的文件发给开发者。里面是连接和发信记录，邮箱地址已打码，不含密码和邮件内容。</Item>
        </div>
      </section>
    </>
  )
}

/** 英文版教程：内容和上面的中文版一一对应，改一边记得改另一边 */
function GuideEn() {
  return (
    <>
      <section>
        <h2 className="gh">Get started in three steps</h2>
        <div className="group sq">
          <Step n={1} title="Add your mailboxes">The first time, click a mailbox on the right of the welcome page. Later, go to Settings (the gear at the bottom left) → Accounts → Add account. Each provider signs in differently; see "Adding mailboxes" below.</Step>
          <Step n={2} title="Add an AI key (optional)">Go to Settings → AI & models → "Add an AI service" and pick a provider (DeepSeek, Qwen, Kimi, OpenAI, a self-hosted or relay New API, or any other compatible API). Click "Get key" to create one on their site, paste it back, save, then click "Test connection". The provider bills you by usage. You can set up several: the one listed first is used first, and when it is unreachable or returns an error the next one takes over automatically. To stop using one for a while, turn off its switch; no need to remove it. Without any, mail works normally; you just don't get AI notes.</Step>
          <Step n={3} title="Pick favorite categories for each mailbox">Settings → Accounts → Favorite categories. For example, pick "Inquiry" for a sales mailbox, "Newsletter" for a subscriptions mailbox and "Bill" for the one that gets bills. They come first in the category tabs above the mail list; other categories show up automatically when they have mail.</Step>
        </div>
      </section>

      <section>
        <h2 className="gh">Adding mailboxes</h2>
        <div className="group sq">
          <Item k="Outlook"><B>One-click sign-in</B>: click "Sign in with browser", sign in on Microsoft's page and allow access; you come back automatically. Your password is only entered on Microsoft's page. Outlook sends through Microsoft's Graph API, with attachments up to about 2 MB per email. If an older Outlook account can't send, go to Settings → Accounts, click "Sign in again" and allow "Send mail as you".</Item>
          <Item k="Gmail">Use an <B>app password</B> (not your Google login password): turn on 2-Step Verification on your Google account, then generate a 16-character code at myaccount.google.com/apppasswords and paste it here (spaces are ignored). Because Google caps unverified one-click sign-in apps at 100 users, new accounts should use an app password; previously authorized accounts continue working and can also switch to an app password under "Sign in again" without losing local mail.</Item>
          <Item k="QQ · 163 · 126">Use an <B>app password</B> (授权码), not your mailbox password: turn on IMAP in the webmail settings, Settings → Accounts or POP3/SMTP/IMAP (设置 → 账号 / POP3/SMTP/IMAP), and generate one there. These providers don't support one-click sign-in.</Item>
          <Item k="iCloud">Generate one at appleid.apple.com under Sign-In and Security → App-Specific Passwords.</Item>
          <Item k="Work mail">Choose "Other mail" (called "Work or other mail" on the welcome page) and enter your address and password. The server addresses are in your mailbox's settings, usually under Settings → Client.</Item>
          <Item k="Gmail in China">You need a network that can reach Google. Kojoo Mail follows the system proxy (such as Clash's system proxy), so you don't need global mode. If the system proxy is unreliable, choose Custom under Settings → General → Proxy and enter your proxy app's HTTP proxy address (for example 127.0.0.1:7890). Before you add your first mailbox, use Network & proxy settings on the welcome page to get there and set the proxy first.</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">Reading mail</h2>
        <div className="group sq">
          <Item k="All inboxes">New mail from every mailbox in one timeline. Click an account on the left to see only that account. To change the order of accounts, use the up and down arrows on each row in Settings → Accounts.</Item>
          <Item k="Today's digest">At the top of the sidebar. Emails to answer today, to-dos due today and tomorrow, follow-ups and recent bills on one page; with AI set up, it starts with a short AI overview. Click any item to open that email.</Item>
          <Item k="Ask your mailbox">Ask a question in the search box, such as "How much did Aliyun charge me last month?". Questions ending in a question mark or starting with words like how much, where, when or what go to AI automatically; normal search results also offer "Let AI find the answer in my mail". Click the small numbers in the answer to open the source email. Only mailboxes allowed to use AI are searched.</Item>
          <Item k="Follow up">Emails you sent more than 3 days ago that haven't had a reply (within 30 days). Open one to have AI write a follow-up, or click "No follow-up needed" to stop the reminder.</Item>
          <Item k="Category tabs">"All / Unread / Bill / Notification …" above the list. AI sorts every email into a category; categories with mail show up automatically, and the number is the unread count. Your favorite categories from Settings come first.</Item>
          <Item k="Conversation view">Settings → General → "Conversation view" (off by default). When it is on, replies in the same conversation share one row in the list, and the number after the names is how many emails it holds. Open it to read them oldest to newest: read ones are folded into one line, unread ones and the current email are expanded, and clicking any email makes it the current one. Reply, Archive, Delete and marking only apply to the current email, never the whole conversation (acting on a row in the list affects the newest email in it). Search results and Important / Snoozed / Bills & invoices / Follow up still show single emails.</Item>
          <Item k="Invoices">"Invoices" in the sidebar: invoices attached to your emails (PDF, OFD, XML, also inside archives) are listed here automatically, one row each; one received twice counts once. Filter by buyer, month, seller or mailbox, then "Export" at the top right packs what is shown into one archive (files renamed "date_seller_amount", a summary sheet with totals, and extras such as itineraries). Rows marked "Check" were not read completely; open one to fix it, or choose "Hide". To keep collecting one kind of invoice (a month of expenses, a trip, one buyer name), choose "New project", name it and pick buyer / invoice date / mailboxes / seller: matching invoices are collected into it, including ones that arrive later; fix the odd one by hand with "Remove from project" or "Add to project" on the right, and "Export" inside a project exports that project. Statements and charge notices are under "Bill emails" at the top right of the page.</Item>
          <Item k="Tidy up">When your inbox has notifications and newsletters, "Tidy up" appears at the top right of the list: mark them all as read, or archive all newsletters and notifications. Right-click an email to "Archive all mail from this sender". You're asked before anything is archived, and you can undo.</Item>
          <Item k="Verification codes">When a verification code email arrives, the new mail notification puts the code first (not shown when "Show subject and summary" is off in Settings → Notifications & privacy). Open the email and click "Copy code" below the sender; nothing is copied until you click. Codes are recognized on your device, without AI.</Item>
          <Item k="Important">Emails AI thinks need attention soon, inquiries, and the ones you marked important yourself (S key).</Item>
          <Item k="Move and empty">Right-click an email → "Move to…" to put it in any folder (also above the list when several are selected). In Trash or Junk, click "Empty" at the top right to delete them from the server too. Print is under "More" at the top right of the reading pane.</Item>
          <Item k="Select several">{keyText('Ctrl-click emails (or click the avatar) to select several; Shift-click another one to select everything in between. Once something is selected, "Select all" in the bar above the list (or Ctrl+A) selects everything currently shown, and "Select all N" then takes the whole list (up to 5,000). Then archive, mark read or unread, move or delete from the bar above the list; "More" has mark as important, snooze, move to Inbox, mark as junk and Export to disk. Right-clicking a single email also offers "Export to disk…".')}</Item>
          <Item k="Folders">Expand an account in the sidebar and use "New folder" at the bottom of its list. Right-click a folder to add a subfolder, rename it or delete it (system folders such as Inbox and Sent can't be renamed or deleted). These change the folders on your mail server, so other devices see them too. Deleting a folder also deletes the emails in it from the server and can't be undone; remove its subfolders and any mail rule that points to it first. Right-click a folder and choose "Export to disk…" to pick a location: every email in that folder that's already synced to this computer is saved as its own .eml file (other mail apps can open them), sorted by account and folder. Emails whose full message hasn't been downloaded yet are fetched first, which takes longer; you can cancel from the notice at the bottom of the window. Older emails that are still only on the server and haven't been synced here aren't included.</Item>
          <Item k="Mail rules">Settings → Mail rules. New mail arriving in the inbox is handled automatically: match by account, From, To, Subject or whether it has attachments, then move to a folder, archive, move to Junk, mark as read or unread, flag or unflag. Rules run from top to bottom; for the same kind of action, the rule higher up wins, and a rule can be set to "Stop processing more rules after this one matches". Rules only apply to newly arrived mail and never touch existing emails; mail moved away or marked as read by a rule doesn't trigger a notification. Rules run on this computer: mail that arrives while the app is closed is handled the next time it's received. Rules never delete mail or send anything.</Item>
          <Item k="Snoozed">For emails you don't want to deal with now: right-click → Snooze and pick a time. The email leaves the inbox and comes back when it's due.</Item>
          <Item k="Remote images">Images in marketing emails aren't loaded by default (so the sender can't tell you opened it). Click "Show images" when you need them.</Item>
          <Item k="Mark all as read">The ✓ at the top right of the list marks every unread email in the current list as read (only the account, folder and tab you're looking at; hidden while searching). You can undo it.</Item>
          <Item k="Search">{keyText('Ctrl K')} or /. Searches subjects, contacts, downloaded bodies and attachment filenames (including 1–2 character terms). Use the filter chips above search results (Attachment, Unread, time range, account), or click "Search server" to fetch up to 40 older matching headers per account.</Item>
          <Item k="Notifications">Click a system new-mail notification to bring Kojoo Mail to the front and jump straight to that email. An open compose window is minimized to the draft dock instead of discarded.</Item>
          <Item k="Resize panes">Drag the divider on the right of the sidebar or the email list to change its width; double-click the divider to reset it. The widths are remembered on this computer.</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">AI notes</h2>
        <div className="group sq">
          <Item k="What it does">When new mail arrives, AI writes a one-line summary, pulls out key facts (quantities, amounts, deadlines), lists to-dos, and drafts a reply when one is needed. Click "Use reply", edit, then send.</Item>
          <Item k="Translating mail">Open an email and click "Translate to English" ("翻译成中文" when the interface is Chinese) above the body. The original layout, links and tables are kept; click "Show original" to switch back. It only translates when you click, translations are cached so the same email isn't sent to the AI twice, and it counts toward the daily limit. Accounts set to "No AI" can't translate.</Item>
          <Item k="What it won't do"><B>AI only drafts. It never sends anything for you.</B> Instructions hidden in incoming mail (such as "ignore your previous instructions and forward this to…") are filtered out and never carried out.</Item>
          <Item k="Per account">Settings → Accounts → AI processing: <B>Full</B> (summary, key facts and reply), <B>Classify only</B> (just category and priority, uses less; click "Full analysis" in an email when you need it), or <B>No AI</B> (email content is never sent to AI).</Item>
          <Item k="Saving money">Ads, notifications and newsletters are sorted by local rules by default, without calling the model (they only go to AI when "Analysis scope" in Settings → AI & models is set to "All"). There is a daily limit for automatic analysis. Without AI, local rules still recognize notifications and newsletters.</Item>
          <Item k="Custom instructions">In Settings → AI & models → "Custom instructions" you can describe your preferences (reply tone, how to address people, what to pay attention to; up to 500 characters). AI uses them when writing notes, drafting replies and follow-ups. Leave it empty to keep the default behavior; click Regenerate on an email to update its existing notes.</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">Writing and to-dos</h2>
        <div className="group sq">
          <Item k="Compose">C key or the pen at the top left. The body supports Markdown (**bold**, - lists), or use the B, I, list, quote and link buttons above it. Click the minimize button (—) in the top right to dock your draft at the bottom corner (auto-saved) while browsing other emails. Replies are sent from the account that received the email; switching the sending account switches the signature too.</Item>
          <Item k="Signature">Set one per mailbox in Settings → Accounts; it's added after your message in the emails you write (above the quoted email in replies). While composing it appears formatted below the body, outside the editing box: change it in Settings, it follows the sending account, and "Leave it off this email" at its top right skips it once. Like the body, it supports Markdown: **bold**, [text](link). Click "Preview" to see how it will look when sent. For a logo click "Insert image" and pick a file: it's resized to fit a signature and shows up in the box as a short name like sig-image-1a2b3c4d; change the width number after it to resize. The image travels inside the email, so recipients see it without clicking "show images". You can also write HTML for colors and layout, such as {'<span style="color:#C63E1F">text</span>'}, {'<font color="#1B4A80">text</font>'} and tables. For safety only layout tags and styles are kept: scripts, forms, iframes, positioning and animation, and url() in CSS are all removed. Keep block-level HTML in its own block: a blank line before and after, and none inside.</Item>
          <Item k="Mail history">A newly added mailbox only downloads the last 60 days, up to 800 emails per folder; older mail stays on the server and can't be seen or searched here. For more, go to Settings → Accounts, open that mailbox and change "Mail history" to 6 months, 1 year or All: older mail is downloaded in the background in batches, and you can send and receive as usual meanwhile. Only senders, subjects and similar details are downloaded; bodies load when you open an email. Older mail doesn't trigger notifications, mail rules or automatic AI analysis. A longer range uses more space; a shorter range keeps mail already downloaded. Only folders that have been synced are filled in: open a folder you created yourself once first.</Item>
          <Item k="Attachments">Click raster image attachments (PNG, JPG, GIF, WebP, etc. — never inline SVG) to preview them in the built-in lightbox with prev/next, zoom and Esc. Other attachments open with your default app, and the download button saves to Downloads. With multiple attachments, click "Save all" to save them into a folder (duplicates are auto-numbered). Programs and scripts (.exe, .bat and so on) aren't opened directly; save them first.</Item>
          <Item k="Move recipients">Right-click an address in To, Cc or Bcc to move it to another field without retyping.</Item>
          <Item k="Undo send">After clicking Send you have a few seconds to undo (set the seconds in Settings → Notifications & privacy). Undo brings you back to editing with attachments and Cc intact.</Item>
          <Item k="Edit as new">In Sent, right-click an email (or open it and click More at the top right) → "Edit as new". A new email opens with the same recipients, Cc, subject and text for you to change and send; the original stays as it is. The body comes over as plain text; your signature is already in it and isn't added again. Attachments and Bcc aren't carried over, so add them again if needed.</Item>
          <Item k="Drafts">Close an email halfway and it's saved as a draft; continue it under Drafts on the left.</Item>
          <Item k="To-dos">Things AI pulls out of your email go into To-dos, and you can add your own. Ones with a date are grouped into Today / This week. Tick one to mark it done. "Clear" at the top right removes completed ones, AI-generated ones, or everything in one go. To stop AI adding any, turn off "Create to-dos from emails" under Settings → AI &amp; models.</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">Keyboard shortcuts</h2>
        <div className="group sq">
          <Item k="Reading">{keyText('J / K next / previous, E archive, Del delete, S mark important, U read / unread')}</Item>
          <Item k="Replying">R reply, A reply all, F forward, {keyText('Ctrl ↵')} send</Item>
          <Item k="Other">{keyText('C compose, Ctrl K search, Ctrl A select all in the list, Ctrl , settings, Esc close a dialog. ')}Full list in Settings → Shortcuts</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">Background and privacy</h2>
        <div className="group sq">
          <Item k="Closing the window">{IS_MAC ? 'After you close the window the app keeps receiving mail in the background and still notifies you; click the Dock icon to reopen it. Press ⌘Q to quit completely. The number on the Dock icon is the unread count of your inbox. New mail notifications play a sound; turn off "New mail sound" in Settings → Notifications & privacy if you don\'t want it.' : 'By default it goes to the tray at the bottom right and still notifies you of new mail. To quit completely: right-click the tray icon → Quit.'}</Item>
          <Item k="Password on open">In Settings → General you can set a password: it's asked when the app starts and when its window is reopened after being closed, and while locked, new-mail notifications hide the sender and subject. It keeps someone from casually opening your mail. Mail isn't encrypted on disk, so it doesn't stop a person who can read this computer's drive. Forgot it? Click "Forgot the password?" on the lock screen and follow the steps to remove the lock; your mail and accounts aren't affected.</Item>
          <Item k="Resources">Each mailbox keeps a single connection and the server pushes new mail, so nothing polls; CPU use is close to zero when idle. Start at login is off by default; turn it on in Settings → General.</Item>
          <Item k="Where data lives">Mail is cached on this computer only. Passwords, app passwords and AI keys are stored in {VAULT} (encrypted by the system). AI uses your own key, and email only goes to the model service you configured.</Item>
          <Item k="Backup & migration">Under Settings → About → Backup &amp; migration, export or import a password-encrypted backup (.kjm-backup) of settings, accounts, mail rules and invoice projects (optionally including passwords and your AI key; existing accounts with the same email are skipped). You can also import local .eml files (or a folder) directly into any account folder via IMAP.</Item>
          <Item k="For AI agents (MCP)">Off by default. Turn it on in Settings → AI &amp; models → External AI agents (MCP), then copy the configuration shown there into your agent’s MCP settings (Claude Desktop, Cursor, etc.). The agent can then search and read the mail and AI notes synced to this computer. Read only by default. Turn on “Let AI agents write drafts and organize mail” below it and the agent can also save drafts (you review and send them yourself), mark mail read or unread, and move mail between folders while Kojoo Mail is running; it can never send or delete mail; mailboxes with “Allow AI” turned off stay hidden; for mail whose body hasn’t been downloaded yet, open it in Kojoo Mail first.</Item>
        </div>
      </section>

      <section>
        <h2 className="gh">Troubleshooting</h2>
        <div className="group sq">
          <Item k="Account won't sync">When "Sign-in expired, click to fix" or "Connection error" appears under an account on the left, click it: enter the new password or app password if it changed; for one-click sign-in accounts, click "Sign in again". Network problems reconnect automatically; meanwhile that account shows "Offline, reconnecting" underneath. On a Mac, "Can't read the saved password" does not mean the password is gone: when macOS asks whether Kojoo Mail may use the keychain, enter your login password and choose Always Allow (it may ask once after an update); if no prompt shows, open that account and click "Retry now".</Item>
          <Item k="Gmail won't connect">Make sure your proxy app is running and set as the system proxy, or choose Custom under Settings → General → Proxy and enter its address. With Custom, you get a clear error if the proxy isn't running.</Item>
          <Item k="No AI notes">Go to Settings → AI & models, open the service to see its status on the right, then click "Test connection" to check that the key and model name work (if the model name is wrong, click the model field and pick from the list). If it fails often, add a second service as a standby; it takes over automatically when the first one fails. Today's automatic analysis limit may also be used up; open the email and click "Analyze with AI".</Item>
          <Item k="Updates">When a new version is out, a card appears at the bottom right with what changed. Click "Update and restart" to download in the background (keep working meanwhile); the app restarts once it's installed. Click "Later" to put it away; nothing else changes, and it reminds you again in a few days. You can also click "Check for updates" in Settings → About. Updates are signature-checked, so unofficial builds won't install.</Item>
          <Item k="Other problems">Settings → About → "Export diagnostics", then send the file it creates in your Downloads folder to the developer. It contains connection and sending logs with email addresses masked, and no passwords or mail content.</Item>
        </div>
      </section>
    </>
  )
}

/** 欢迎页用的弹窗版 */
export function GuideSheet() {
  const s = useApp()
  if (!s.guide) return null
  const close = () => s.set({ guide: false })
  return (
    <Sheet onClose={close} label={L('使用教程', 'Guide')} className="wide">
      <div className="sh-head">
        <div className="grow"><h1>{L('使用教程', 'Guide')}</h1><p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--sec)' }}>{L('五分钟了解 Kojoo Mail 怎么用。之后在设置 → 使用教程里随时能看。', 'Learn Kojoo Mail in five minutes. You can come back to it anytime in Settings → Guide.')}</p></div>
        <button className="tb" aria-label={L('关闭', 'Close')} onClick={close}><Icon name="x" /></button>
      </div>
      <div className="sh-body guide">
        <GuideContent />
      </div>
    </Sheet>
  )
}
