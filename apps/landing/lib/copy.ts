/**
 * Every sentence on the landing page. Components read from here and hold no text of their own.
 * Facts such as commands, provider names and timings live in data.ts.
 * The limit after each slot is the longest it may be, in characters.
 */
export const copy = {
  meta: {
    /** 60 */
    title: "VM Bridge: T3 Code and OpenCode agents on cloud VMs",
    /** 160 */
    description:
      "Run T3 Code and OpenCode agents on VMs from your own provider. Repositories share VMs with room, and idle VMs sleep until your next message.",
  },

  nav: { how: "Setup", opencode: "OpenCode", providers: "Providers", docs: "Docs", github: "GitHub" },

  hero: {
    /** 48. One line on desktop, two on a phone. */
    title: "T3 Code and OpenCode agents on cloud VMs",
    /** 150. What it does and why it matters, in one or two sentences. */
    body: "Pair T3 Code once, or run vb opencode in a repository. The agents work on VMs from your provider, which sleep when idle and wake on your next message.",
    /** 20 */
    cloudflare: "Deploy to Cloudflare",
    /** 40. Sits under the diagram, which visitors can click. */
    hint: "Click a VM to sleep or wake it",
  },

  /** The button that copies lib/prompt.ts, beside every install command. 30 each. */
  agentPrompt: { copy: "Copy prompt for your agent", copied: "Copied, paste it in" },

  /** Labels on the diagram of devices, VM Bridge and VMs. 16 each. */
  diagram: {
    devices: "Devices",
    bridge: "VM Bridge",
    vms: "Cloud VMs",
    online: "Online",
    asleep: "Asleep",
    waking: "Waking",
  },

  /** Four steps from install to a running project: number, title and body. */
  steps: {
    /** 40 */
    title: "Setup takes four steps",
    /** 140 */
    body: "Run one executable on macOS or Linux. After the first command, all configuration happens in the browser.",
    /** Each title 24, each body 150. */
    items: [
      {
        title: "Run VM Bridge",
        body: "Run vmbridge and open the setup link it prints to choose a dashboard password. It keeps its data in ~/.vmbridge and serves /dashboard on port 3774.",
      },
      {
        title: "Choose a provider",
        body: "Add a key for Instabox (recommended), Agent37 (cheapest) or twelve more. Then connect GitHub, sign in your agents, and set VM size and idle timeout.",
      },
      {
        title: "Pair T3 Code or OpenCode",
        body: "Paste a pairing link from Settings, Devices into T3 Code as a remote environment, or run vb opencode in a repository. Each device gets its own token.",
      },
      {
        title: "Open a repository",
        body: "VM Bridge clones it onto a VM with room, or makes a new VM with T3, Codex, Claude Code and OpenCode when none has room.",
      },
    ],
  },

  /** `vb opencode` on the home page, beside a frame of a real session. */
  openCodeHome: {
    /** 40 */
    title: "OpenCode here, the agent on a VM",
    /** 160 */
    body: "Run vb opencode in a repository. OpenCode opens in your terminal, and the agent works in its own worktree on a VM.",
    /** Each 110. */
    points: [
      "The sidebar shows the branch, its pull request with checks and review, and the VM it runs on.",
      "Dev servers the agent starts on the VM open on localhost.",
      "An idle VM sleeps, and your next prompt wakes it.",
      "Close OpenCode and the worktree goes, unless it holds unpushed work. vb opencode resume opens it again.",
    ],
    /** 120 */
    alt: "OpenCode in a terminal, with the VM Bridge sidebar showing the repository, branch, VM and its state",
  },

  /** The life of one VM, drawn as a timeline with four states. */
  lifecycle: {
    /** 40 */
    title: "Awake only when in use",
    /** 160 */
    body: "VM Bridge tracks open clients, running turns, pending approvals and OpenCode agents. When a VM sits idle, it saves the threads and puts the VM to sleep.",
    /** Each name 10, each body 110. */
    states: [
      { name: "Online", body: "The VM is running and connected to VM Bridge. Agents handle turns and stream replies back to T3 Code." },
      { name: "Idle", body: "Nothing uses it: no turn, approval, automation or OpenCode agent. The 5-minute default timer starts." },
      { name: "Asleep", body: "VM Bridge saves each thread and pauses, stops, or checkpoints the VM. Threads stay readable in T3 Code." },
      { name: "Waking", body: "Send a message or an OpenCode prompt and VM Bridge brings the VM back with your files, then delivers it." },
    ],
  },

  /**
   * A small copy of a T3 Code thread beside the lifecycle states. The visitor presses Send, the sleeping VM wakes,
   * the agent replies, and after a few idle seconds the VM sleeps again. Exchanges are used in order, then repeat.
   */
  demo: {
    /** 8 */
    send: "Send",
    /** 40. Shown in the thread while the VM wakes. The VM name follows it. */
    waking: "Waking",
    /** 50. Shown in the thread once the VM is asleep again. */
    asleep: "The VM is asleep. Showing the saved copy.",
    /** Each message 50, each reply 130. An ordinary coding request and the agent's plain report of what it did. */
    exchanges: [
      {
        message: "Add rate limiting to the login route",
        reply: "Limited POST /login to 10 requests a minute per IP in src/routes/login.ts. Added 3 tests, and the auth suite passes.",
      },
      {
        message: "Split the invoice parser out of billing.ts",
        reply: "Moved parseInvoice and its helpers to src/invoice-parser.ts and updated 6 imports. Typecheck and all 24 billing tests pass.",
      },
      {
        message: "Why is the orders query slow?",
        reply: "getOrderSummary in src/db/orders.ts filters by created_at, which has no index, so it scans the whole orders table.",
      },
    ],
  },

  /** A short request log showing which calls the bridge answers itself and which go to a VM. */
  routing: {
    /** 40 */
    title: "One connection, routed per project",
    /** 170 */
    body: "To T3 Code, VM Bridge looks like a single T3 server. It keeps one connection to each awake VM, routes calls by project or thread, and answers local reads itself.",
    /** Column headings, 12 each. */
    columns: { call: "Request", target: "Answered by", time: "Time" },
    /** Each 90. One line under the log per kind of request. */
    notes: {
      bridge: "Config, the project list, and sleeping threads come from VM Bridge in about 1 ms.",
      vm: "Messages, file browsing, and Git status go to the thread's VM, about 160 to 320 ms away.",
    },
  },

  /** The fourteen providers on a ring around the bridge mark. */
  providers: {
    /** 40 */
    title: "Fourteen supported sandbox providers",
    /** 150 */
    body: "Use your own accounts and API keys, and add several providers at once.",
  },

  /** Screenshots of the dashboard behind four tabs. */
  dashboard: {
    /** 40 */
    title: "A web dashboard behind one password",
    /** 150 */
    body: "Inspect VMs, request logs, and spending at /dashboard. The API never returns saved secrets, and logs never store message text or tokens.",
    /** Each label 10, each caption 90. */
    tabs: {
      canvas: { label: "Canvas", caption: "Your devices, VM Bridge, and each VM with the repositories on it and its state." },
      logs: { label: "Logs", caption: "Filterable stream of every call, its source, and how long it took." },
      usage: { label: "Usage", caption: "Estimated spend per provider and VM, hours awake and asleep, and a monthly budget." },
      settings: { label: "Settings", caption: "VM size, idle timeout, repositories, environment variables, devices and addresses." },
    },
  },

  /** The command reference: a static list beside one live terminal. */
  cli: {
    /** 40 */
    title: "Nine commands",
    /** 150 */
    body: "Run VM Bridge in a terminal or as a login service. It answers on this machine and Tailscale, and on your local network once you turn it on.",
  },

  install: {
    /** 40 */
    title: "One executable for macOS and Linux",
    /** 110 */
    body: "One command puts the server, dashboard, and CLI in ~/.local/bin. vmbridge update installs new releases.",
    /** 20 */
    docs: "Read the docs",
  },

  /** The questions, opening in place. Answers live in data.faq so structured data and llms.txt share them. */
  docs: {
    eyebrow: "Docs",
    /** 30 */
    title: "How VM Bridge works",
    /** 160 */
    body: "Install it, add a provider, then pair T3 Code or run vb opencode. How work reaches a VM, when VMs sleep and wake, and where your keys live.",
    faq: "Read the FAQ",
    issue: "Open an issue",
    stuck: "Still stuck?",
    stuckBody: "The FAQ answers the common questions. Anything else, open an issue on GitHub.",
  },
  /** The docs section on OpenCode, which reads every line from here. */
  opencode: {
    /** 30 */
    title: "Use with OpenCode",
    /** 200 */
    body: "Run vb opencode inside a repository. VM Bridge finds or adds its project, picks a VM as it would for a new thread, makes a worktree there and opens OpenCode in it.",
    /** The command, run inside a repository. */
    run: "vb opencode",
    /** About the command. */
    runNotes: [
      "Add an OpenCode key in Accounts or connect a provider in OpenCode on the VM.",
      "It needs OpenCode 2 on this computer: npm install -g @opencode/cli.",
      "Each run gets its own worktree on a new opencode/ branch, from your current branch if origin has it, else the default branch. --branch picks another.",
      "OpenCode's sidebar shows the repository, the branch and how far it is from the default branch, its pull request with checks and review, and the VM with its state. Dev servers the agent starts on the VM open on localhost here.",
      "When you close OpenCode, VM Bridge removes the worktree in the background, unless it has uncommitted or untracked files, commits that are not pushed, or an OpenCode agent still working. A worktree on a sleeping VM stays too.",
      "vb opencode resume lists the worktrees still on the VMs, last used first, with each one's branch, pull request and whether its VM is running, without waking any. Pick one and OpenCode opens on its VM, in the session you last prompted there.",
      "On the computer VM Bridge runs on, it signs itself in. On another, run vb login once with a pairing link from Devices.",
      "vb is a short name for vmbridge.",
    ],
    /** 60. Before the steps for connecting an OpenCode app by hand. */
    connect: "To connect an OpenCode app to a project yourself:",
    /** The steps, in order. */
    steps: [
      "Open a VM on the dashboard and choose Connect OpenCode next to its repository.",
      "In the OpenCode app, choose Connect to a server and paste the address and password, or scan the dialog's QR code from your phone.",
    ],
    /** 80. Before the terminal command. */
    terminal: "In a terminal, put the password in OPENCODE_PASSWORD and run:",
    /** With an example of the address the dashboard shows. */
    command: "opencode --server https://bridge.example.com/opencode/my-project",
    notes: [
      "A sleeping VM wakes on the first request, so a prompt in OpenCode wakes it.",
      "Agents keep running after OpenCode closes. The VM sleeps once no OpenCode agent is running and nothing has used it for the idle time.",
      "The dashboard lists each VM's OpenCode sessions beside its T3 Code threads.",
      "Each QR code works once, for 5 minutes. The QR code appears only when VM Bridge has an address other devices can reach.",
      "New password, in the same dialog, signs out every OpenCode client of that project.",
      "Codex and Claude sign-ins in VM Bridge stay with T3 Code.",
    ],
  },
  faq: {
    /** 40 */
    title: "Questions",
    /** 30. The link under the home FAQ title to the full list; {n} is faq.length. */
    all: "All {n} questions",
  },

  /** The fixed status line: the page's own sleep state, like a VM's. {n} is the countdown. */
  status: {
    /** 10 */
    awake: "awake",
    /** 30 */
    idle: "idle, sleeping in {n}s",
    /** 30 */
    asleep: "asleep. move to wake",
    /** 10 */
    waking: "waking",
    /** 30 */
    hint: "type sleep in the terminal",
  },

  /** The live terminal's interactive parts. */
  terminal: {
    /** 12. Shown in the terminal strip once it can be typed in. */
    hint: "try: help",
    /** 30. Accessible name of the prompt input. */
    label: "Type a command",
    /** 30 */
    sleeping: "putting the page to sleep",
    /** 10 */
    awake: "awake",
    /** 40. {cmd} is the unknown first word. */
    notFound: "zsh: command not found: {cmd}",
    /** Command help lines: the command, then a two-to-four word description. */
    help: [
      ["vmbridge", "start the bridge"],
      ["vmbridge stop", "stop the bridge"],
      ["vmbridge service install", "run at login"],
      ["vmbridge service uninstall", "drop service"],
      ["vmbridge password", "new dashboard password"],
      ["vmbridge update", "install latest release"],
      ["vmbridge opencode", "open OpenCode on a VM"],
      ["vmbridge opencode resume", "reopen a worktree"],
      ["vmbridge login", "sign in to a bridge"],
      ["help", "list commands"],
      ["sleep", "put page to sleep"],
      ["wake", "wake the page"],
      ["clear", "clear the terminal"],
    ],
  },

  footer: {
    /** 60 */
    line: "VM Bridge runs T3 Code and OpenCode agents on cloud VMs.",
    /** 20. Before " · v{site.version}". */
    license: "MIT license",
    /** 20. Label above the sponsor badges. */
    supporters: "Supported by",
    /** The two link-column labels. */
    site: "Site",
    project: "Project",
    /** Link texts in the two columns. */
    links: {
      setup: "Setup",
      opencode: "OpenCode",
      sleepWake: "Sleep and wake",
      providers: "Providers",
      dashboard: "Dashboard",
      commands: "Commands",
      faq: "FAQ",
      blog: "Blog",
      docs: "Docs",
      install: "Install",
      github: "GitHub",
      releases: "Releases",
      license: "License",
    },
  },
} as const;
