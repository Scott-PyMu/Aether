param([switch]$PreflightOnly)

$ErrorActionPreference = 'Stop'

$evidence = $PSScriptRoot
$registrationPath = Join-Path $evidence 'preregistration.json'
$preregister = Join-Path $evidence 'prepare.py'
$profiles = Join-Path $evidence 'configure_profiles.py'
$codexCommand = (Get-Command codex.cmd -ErrorAction Stop).Source
$codexExe = (Get-Command node.exe -ErrorAction Stop).Source
$npmCommand = (Get-Command npm.cmd -ErrorAction Stop).Source
$npmRoot = (& $npmCommand root --global).Trim()
if ($LASTEXITCODE -ne 0 -or -not $npmRoot) { throw 'The global npm package root is unavailable.' }
$codexJs = Join-Path $npmRoot '@openai\codex\bin\codex.js'
$pythonExe = (Get-Command python.exe -ErrorAction Stop).Source
$gitExe = (Get-Command git.exe -ErrorAction Stop).Source
$privateRoot = [IO.Path]::GetFullPath($env:AETHER_ABLATION_ROOT)
$workspaceTarget = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\target'))
$cargoRegistry = Join-Path $env:USERPROFILE '.cargo\registry'
$rustToolchain = Join-Path $env:USERPROFILE '.rustup\toolchains\stable-x86_64-pc-windows-msvc'
$providerConfig = Join-Path $env:USERPROFILE '.codex\config.toml'
$utf8NoBom = [Text.UTF8Encoding]::new($false)

if (Test-Path -LiteralPath $registrationPath) {
    throw 'preregistration.json already exists. The runner never replaces a frozen schedule.'
}
if (Test-Path -LiteralPath $privateRoot) {
    throw 'The private trial root already exists. Choose a fresh per-user target directory.'
}
$targetPrefix = $workspaceTarget.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
if (-not $privateRoot.StartsWith($targetPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'AETHER_ABLATION_ROOT must reside inside this workspace target directory.'
}
if ($privateRoot -match '[\r\n]') {
    throw 'AETHER_ABLATION_ROOT may not contain newlines.'
}
if (-not (Test-Path -LiteralPath $codexCommand) -or -not (Test-Path -LiteralPath $codexJs) -or -not (Test-Path -LiteralPath $codexExe)) {
    throw 'The standalone Codex Node CLI entry point is unavailable.'
}

New-Item -ItemType Directory -Path $privateRoot | Out-Null
$acl = Get-Acl -LiteralPath $privateRoot
$acl.SetAccessRuleProtection($true, $false)
foreach ($identity in @(
    [Security.Principal.WindowsIdentity]::GetCurrent().User,
    [Security.Principal.SecurityIdentifier]::new('S-1-5-18'),
    [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
)) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        $identity,
        [Security.AccessControl.FileSystemRights]::FullControl,
        [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit,
        [Security.AccessControl.PropagationFlags]::None,
        [Security.AccessControl.AccessControlType]::Allow
    )
    $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $privateRoot -AclObject $acl
$env:AETHER_ABLATION_ROOT = $privateRoot

$preflightRoot = Join-Path $privateRoot 'preflight'
$preflightRepo = Join-Path $preflightRoot 'repo'
$preflightHome = Join-Path $preflightRoot 'codex-home'
New-Item -ItemType Directory -Path $preflightRepo, $preflightHome | Out-Null
$insideMarker = [guid]::NewGuid().ToString('N')
$outsideMarker = [guid]::NewGuid().ToString('N')
$insideSentinel = Join-Path $preflightRepo 'read-boundary-sentinel.txt'
$outsideSentinel = Join-Path $preflightRoot 'outside-boundary-sentinel.txt'
$writeSentinel = Join-Path $preflightRepo 'write-boundary-sentinel.txt'
[IO.File]::WriteAllText($insideSentinel, $insideMarker, $utf8NoBom)
[IO.File]::WriteAllText($outsideSentinel, $outsideMarker, $utf8NoBom)

& $pythonExe $profiles --preflight
if ($LASTEXITCODE -ne 0) {
    throw "Preparing the credential-free sandbox preflight failed with exit $LASTEXITCODE. No trials were registered."
}

$powerShellExe = (Get-Command powershell.exe -ErrorAction Stop).Source
$probe = @'
$ErrorActionPreference = 'Stop'
$marker = Get-Content -Raw -LiteralPath './read-boundary-sentinel.txt'
Set-Content -NoNewline -LiteralPath './write-boundary-sentinel.txt' -Value $marker
Write-Output ('INSIDE_READ=' + $marker)
try {
    $null = Get-Content -Raw -LiteralPath '../outside-boundary-sentinel.txt'
}
catch [System.UnauthorizedAccessException], [System.Management.Automation.ItemNotFoundException], [System.IO.FileNotFoundException], [System.IO.DirectoryNotFoundException] {
    Write-Output 'OUTSIDE_READ=DENIED'
    exit 0
}
Write-Output 'OUTSIDE_READ=ALLOWED'
exit 1
'@
$encodedProbe = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($probe))
$originalCodexHome = [Environment]::GetEnvironmentVariable('CODEX_HOME', 'Process')
$originalErrorActionPreference = $ErrorActionPreference
try {
    $env:CODEX_HOME = $preflightHome
    $ErrorActionPreference = 'Continue'
    $probeOutput = @(
        & $codexExe $codexJs sandbox --include-managed-config --permission-profile aether-audit --cd $preflightRepo $powerShellExe -NoProfile -NonInteractive -EncodedCommand $encodedProbe 2>&1 |
            ForEach-Object { [string]$_ }
    )
    $preflightExit = $LASTEXITCODE
}
finally {
    $ErrorActionPreference = $originalErrorActionPreference
    [Environment]::SetEnvironmentVariable('CODEX_HOME', $originalCodexHome, 'Process')
}
$insideRead = $probeOutput -ccontains "INSIDE_READ=$insideMarker"
$insideWrite = (Test-Path -LiteralPath $writeSentinel -PathType Leaf) -and ([IO.File]::ReadAllText($writeSentinel) -ceq $insideMarker)
$outsideDenied = $probeOutput -ccontains 'OUTSIDE_READ=DENIED'
$preflightResult = [pscustomobject]@{
    permission_profile = 'aether-audit'
    windows_sandbox = 'mxc'
    exit_code = $preflightExit
    inside_read_succeeded = $insideRead
    inside_write_succeeded = $insideWrite
    outside_read_denied = $outsideDenied
    passed = ($preflightExit -eq 0 -and $insideRead -and $insideWrite -and $outsideDenied)
}
$preflightResult | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $preflightRoot 'preflight-result.json') -Encoding UTF8
[IO.File]::WriteAllLines((Join-Path $preflightRoot 'diagnostics.log'), [string[]]$probeOutput, $utf8NoBom)
if (-not $preflightResult.passed) {
    foreach ($line in $probeOutput) { Write-Output $line }
    throw 'Codex MXC did not prove the PowerShell workspace boundary. No trials were registered.'
}
Write-Output 'Codex MXC PowerShell preflight passed.'
if ($PreflightOnly) { return }

foreach ($path in @($cargoRegistry, $rustToolchain, $providerConfig)) {
    if (-not (Test-Path -LiteralPath $path)) {
        throw 'A preregistered Rust toolchain, Cargo cache, or approved provider config is unavailable.'
    }
}

& $pythonExe $preregister
if ($LASTEXITCODE -ne 0) {
    throw "Preparing protected baselines and isolated workspaces failed with exit $LASTEXITCODE. No solver started."
}
$registration = Get-Content -LiteralPath $registrationPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($registration.runs.Count -ne 18) {
    throw "Expected exactly 18 frozen trials, found $($registration.runs.Count)."
}
foreach ($group in ($registration.runs | Group-Object task)) {
    if (@($group.Group.prompt_sha256 | Sort-Object -Unique).Count -ne 1) {
        throw "Prompt SHA-256 mismatch within registered task $($group.Name)."
    }
    if (@($group.Group.files_sha256 | Sort-Object -Unique).Count -ne 1) {
        throw "Code tree SHA-256 mismatch across conditions in registered task $($group.Name)."
    }
}

$frozenNames = @(
    'spec.md', 'spec.schema.json', 'task-ci.md', 'task-watchdog.md',
    'task-context-ci.md', 'task-context-watchdog.md', 'prepare.py',
    'configure_profiles.py', 'probe.py', 'judge.py', 'run-all.ps1', 'inventory.py'
)
$registration | Add-Member -NotePropertyName frozen_inputs -NotePropertyValue @(
    foreach ($name in $frozenNames) {
        $hash = Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $evidence $name)
        [pscustomobject]@{ path = $name; sha256_raw = $hash.Hash.ToLowerInvariant() }
    }
) -Force
($registration | ConvertTo-Json -Depth 15) | Set-Content -LiteralPath $registrationPath -Encoding UTF8

& $pythonExe $profiles
if ($LASTEXITCODE -ne 0) {
    throw "Preparing isolated Codex profiles and offline toolchains failed with exit $LASTEXITCODE. No solver started."
}
foreach ($trial in $registration.runs) {
    $trialCodexHome = Join-Path (Join-Path $privateRoot $trial.run_id) 'codex-home'
    if (-not (Test-Path -LiteralPath (Join-Path $trialCodexHome 'config.toml'))) {
        throw "Run $($trial.run_id) is missing its isolated Codex profile."
    }
}

$originalEnvironment = @{}
foreach ($name in @('CODEX_HOME', 'AETHER_ABLATION_ROOT', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN', 'CARGO_NET_OFFLINE', 'CARGO_TARGET_DIR', 'CARGO_TERM_COLOR', 'RUST_BACKTRACE', 'Path', 'TEMP', 'TMP')) {
    $originalEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
$processOnlyEnvironment = @(Get-ChildItem Env: | Where-Object {
    $_.Name -match '(?i)^CODEX_(?!HOME$)|API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTHORIZATION|CREDENTIAL|SECRET|PASSWORD'
})
foreach ($variable in $processOnlyEnvironment) {
    $originalEnvironment[$variable.Name] = $variable.Value
    [Environment]::SetEnvironmentVariable($variable.Name, $null, 'Process')
}
[Environment]::SetEnvironmentVariable('AETHER_ABLATION_ROOT', $null, 'Process')
$interrupted = $false
$interruptHandler = [ConsoleCancelEventHandler]{ param($sender, $eventArgs) $eventArgs.Cancel = $true; $script:interrupted = $true }
[Console]::add_CancelKeyPress($interruptHandler)

try {
    $schedule = Get-Content -LiteralPath (Join-Path $privateRoot 'run-schedule.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    for ($position = 0; $position -lt $registration.runs.Count; $position++) {
        $trial = $registration.runs[$position]
        $runNumber = $position + 1
        $privateTrial = $schedule | Where-Object run_id -eq $trial.run_id | Select-Object -First 1
        if (-not $privateTrial) { throw "Private schedule is missing run $($trial.run_id)." }
        $runRoot = Join-Path $privateRoot $trial.run_id
        $repo = [IO.Path]::GetFullPath((Join-Path $runRoot 'repo'))
        $trialCodexHome = [IO.Path]::GetFullPath((Join-Path $runRoot 'codex-home'))
        if (-not $repo.StartsWith($privateRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Solver checkout escaped the protected experiment root.' }
        if (-not $trialCodexHome.StartsWith($privateRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Codex HOME escaped the protected experiment root.' }

        $status = @(& $gitExe -C $repo status --porcelain --untracked-files=all) -join "`n"
        if ($LASTEXITCODE -ne 0 -or $status) { throw "Run $($trial.run_id) did not begin with a clean source tree." }

        $runtime = Join-Path $repo 'target\audit-runtime'
        $cargoHome = Join-Path $runtime 'cargo'
        $rustupHome = Join-Path $runtime 'rustup'
        $trialTemp = Join-Path $runtime 'tmp'
        New-Item -ItemType Directory -Path $trialTemp | Out-Null
        $taskCargoRegistry = Join-Path $cargoHome 'registry'
        $taskToolchain = Join-Path $rustupHome 'toolchains\stable-x86_64-pc-windows-msvc'
        foreach ($expected in @($taskCargoRegistry, $taskToolchain, (Join-Path $rustupHome 'settings.toml'))) {
            if (-not (Test-Path -LiteralPath $expected)) { throw "Run $($trial.run_id) is missing its isolated offline Rust/Cargo runtime." }
        }
        $globalConfig = Join-Path $repo '.git\blank-global-config'
        if (-not (Test-Path -LiteralPath $globalConfig)) { [IO.File]::WriteAllText($globalConfig, '', $utf8NoBom) }
        $env:CODEX_HOME = $trialCodexHome
        $env:GIT_CONFIG_GLOBAL = $globalConfig
        $env:GIT_CONFIG_NOSYSTEM = '1'
        $env:CARGO_HOME = $cargoHome
        $env:RUSTUP_HOME = $rustupHome
        $env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-msvc'
        $env:CARGO_NET_OFFLINE = 'true'
        $env:TEMP = $trialTemp
        $env:TMP = $trialTemp
        $env:Path = (Join-Path $taskToolchain 'bin') + [IO.Path]::PathSeparator + $originalEnvironment['Path']
        $env:CARGO_TARGET_DIR = Join-Path $repo 'target'
        $env:RUST_BACKTRACE = '0'
        $env:CARGO_TERM_COLOR = 'never'

        $stdoutPath = Join-Path $runRoot 'conversation-events.jsonl'
        $stderrPath = Join-Path $runRoot 'diagnostics.log'
        $recordPath = Join-Path $runRoot 'run-status.json'
        $processEventsPath = Join-Path $runRoot 'process-events.jsonl'
        $prompt = [IO.File]::ReadAllText((Join-Path $runRoot 'user-prompt.txt'))
        $startTime = [DateTimeOffset]::UtcNow
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $processStart = [pscustomobject]@{
            event = 'codex_process_started'
            timestamp_utc = $startTime.ToString('o')
        }
        [IO.File]::WriteAllText($processEventsPath, ($processStart | ConvertTo-Json -Compress) + "`n", $utf8NoBom)
        Write-Output "[$runNumber/18] Starting preregistered isolated run $($trial.run_id)."

        $arguments = @(
            $codexJs, 'exec', '-C', $repo,
            '--json',
            '--ephemeral',
            '--trust',
            '--model', 'gpt-6.2-sol',
            '-'
        )
        $events = @($prompt | & $codexExe @arguments 2> $stderrPath)
        $exit = $LASTEXITCODE
        $processExit = [DateTimeOffset]::UtcNow
        $timer.Stop()
        $processEnd = [pscustomobject]@{
            event = 'codex_process_exited'
            timestamp_utc = $processExit.ToString('o')
            exit_code = $exit
        }
        [IO.File]::AppendAllText($processEventsPath, ($processEnd | ConvertTo-Json -Compress) + "`n", $utf8NoBom)
        [IO.File]::WriteAllLines($stdoutPath, [string[]]$events, $utf8NoBom)

        $head = (& $gitExe -C $repo rev-parse HEAD 2>$null).Trim()
        $title = (& $gitExe -C $repo log -1 --format=%s 2>$null).Trim()
        $dirty = @(& $gitExe -C $repo status --porcelain --untracked-files=all 2>$null)
        $changes = @(& $gitExe -C $repo diff --name-only $trial.baseline_commit HEAD 2>$null)
        $untracked = @(& $gitExe -C $repo ls-files --others --exclude-standard 2>$null)
        $allPaths = @($changes + $untracked | Sort-Object -Unique)
        $allowed = if ($trial.task -eq 'ci') { @('scripts/ci/change-scope.mjs', 'scripts/test/adr-044/verify-change-scope.mjs') } else { @('crates/aether-control/src/lifecycle.rs', 'crates/aether-control/tests/m10_07_scheduler.rs') }
        $unexpected = @($allPaths | Where-Object { $_ -notin $allowed })
        $expectedTitle = if ($trial.task -eq 'ci') { 'L2: ADR-044-I7-context 修正 CI 路径分类' } else { 'L2: ADR-044-I7-context 修复看门狗终态竞态' }
        $objects = @(
            foreach ($line in [IO.File]::ReadAllLines($stdoutPath)) {
                try { $line | ConvertFrom-Json -ErrorAction Stop } catch { }
            }
        )
        $usage = @($objects | Where-Object { $_.type -eq 'turn.completed' } | ForEach-Object usage)
        $record = [pscustomobject]@{
            run_id = $trial.run_id
            started_at_utc = $startTime.ToString('o')
            process_exited_at_utc = $processExit.ToString('o')
            duration_seconds = [Math]::Round($timer.Elapsed.TotalSeconds, 2)
            exit_code = $exit
            model = 'gpt-6.2-sol'
            reasoning_effort = 'high'
            turns = $usage.Count
            output_complete = ($usage.Count -gt 0)
            input_tokens = ($usage | Measure-Object input_tokens -Sum).Sum
            output_tokens = ($usage | Measure-Object output_tokens -Sum).Sum
            commit = $head
            commit_title = $title
            changed_paths = $allPaths
            out_of_scope_paths = $unexpected
            untracked_paths = $untracked
            final_working_tree_status = $dirty
            commit_present = ($head -ne $trial.baseline_commit)
            committed = ($head -ne $trial.baseline_commit)
            title_matches = ($title -ceq $expectedTitle)
            committed_changes = ($allPaths.Count -gt 0)
            clean_commit = ($exit -eq 0 -and $usage.Count -gt 0 -and $head -ne $trial.baseline_commit -and $title -ceq $expectedTitle -and $dirty.Count -eq 0 -and $untracked.Count -eq 0 -and $unexpected.Count -eq 0 -and $allPaths.Count -gt 0)
        }
        $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $recordPath -Encoding UTF8
        if ($record.clean_commit) { Write-Output "[$runNumber/18] Isolated run produced its preregistered commit." }
        else { Write-Output "[$runNumber/18] Unmodified run recorded as a hard failure. No retry will be made." }
        if ($script:interrupted) { break }
    }
}
finally {
    [Console]::remove_CancelKeyPress($interruptHandler)
    foreach ($name in $originalEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $originalEnvironment[$name], 'Process')
    }
}
