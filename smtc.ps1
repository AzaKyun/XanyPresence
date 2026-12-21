param(
    [string]$SourceFile = "",
    [switch]$Once
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WinFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", SetLastError=true)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
"@

$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

function Get-ActiveAppName {
    try {
        $hwnd = [WinFocus]::GetForegroundWindow()
        if ($hwnd -eq [IntPtr]::Zero) { return "" }
        $pidOut = 0
        [void][WinFocus]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
        if ($pidOut -gt 0) {
            $proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
            if ($proc -and $proc.ProcessName) { return $proc.ProcessName }
        }
    } catch {}
    return ""
}

function Get-RunningGameName {
    try {
        $knownGames = @{
            'VALORANT-Win64-Shipping' = 'VALORANT'
            'VALORANT' = 'VALORANT'
            'League of Legends' = 'League of Legends'
            'LeagueClientUx' = 'League of Legends'
            'cs2' = 'Counter-Strike 2'
            'csgo' = 'Counter-Strike: Global Offensive'
            'FortniteClient-Win64-Shipping' = 'Fortnite'
            'RobloxPlayerBeta' = 'Roblox'
            'Minecraft.Windows' = 'Minecraft Bedrock'
            'GTA5' = 'Grand Theft Auto V'
            'GTA5_Enhanced' = 'Grand Theft Auto V'
            'FiveM' = 'FiveM'
            'FiveM_GTAProcess' = 'FiveM'
            'r5apex' = 'Apex Legends'
            'Overwatch' = 'Overwatch 2'
            'RocketLeague' = 'Rocket League'
            'GenshinImpact' = 'Genshin Impact'
            'StarRail' = 'Honkai: Star Rail'
            'ZenlessZoneZero' = 'Zenless Zone Zero'
            'ELDENRING' = 'Elden Ring'
            'Cyberpunk2077' = 'Cyberpunk 2077'
            'TslGame' = 'PUBG: BATTLEGROUNDS'
            'RainbowSix' = 'Rainbow Six Siege'
            'RainbowSix_Vulkan' = 'Rainbow Six Siege'
            'RainbowSix_BE' = 'Rainbow Six Siege'
            'DeadByDaylight-Win64-Shipping' = 'Dead by Daylight'
            'dota2' = 'Dota 2'
            'Palworld-Win64-Shipping' = 'Palworld'
            'Marvel-Win64-Shipping' = 'Marvel Rivals'
            'Terraria' = 'Terraria'
            'Stardew Valley' = 'Stardew Valley'
            'GeometryDash' = 'Geometry Dash'
            'osu!' = 'osu!'
            'HollowKnight' = 'Hollow Knight'
            'hollow_knight' = 'Hollow Knight'
            'Phasmophobia' = 'Phasmophobia'
            'Lethal Company' = 'Lethal Company'
            'REPO' = 'R.E.P.O.'
            'Among Us' = 'Among Us'
            'RustClient' = 'Rust'
            'SoTGame' = 'Sea of Thieves'
            'ForzaHorizon5' = 'Forza Horizon 5'
            'EscapeFromTarkov' = 'Escape from Tarkov'
            'helldivers2' = 'Helldivers 2'
            'bg3' = "Baldur's Gate 3"
            'bg3_dx11' = "Baldur's Gate 3"
            'RDR2' = 'Red Dead Redemption 2'
            'RedDeadRedemption2' = 'Red Dead Redemption 2'
        }

        $procs = Get-Process -ErrorAction SilentlyContinue
        foreach ($p in $procs) {
            if ($knownGames.ContainsKey($p.ProcessName)) {
                return $knownGames[$p.ProcessName]
            }
            if ($p.ProcessName -eq 'javaw' -and $p.MainWindowTitle -match 'Minecraft|Lunar Client|Badlion|Feather') {
                return 'Minecraft'
            }
        }

        $ignoreProcs = @('steam','steamwebhelper','EpicGamesLauncher','RiotClientServices','RiotClientUx','EADesktop','Battle.net','upc','UbisoftConnect','chrome','msedge','opera','firefox','brave','Discord','Spotify','Code','explorer','XanyPresence','electron')
        foreach ($p in $procs) {
            if ($p.MainWindowHandle -eq [IntPtr]::Zero -or -not $p.MainWindowTitle) { continue }
            if ($ignoreProcs -contains $p.ProcessName) { continue }
            try {
                $exePath = $p.Path
                if ($exePath -and ($exePath -match '\\steamapps\\common\\([^\\]+)\\' -or $exePath -match '\\Epic Games\\([^\\]+)\\' -or $exePath -match '\\XboxGames\\([^\\]+)\\')) {
                    $folderGame = $Matches[1]
                    if ($folderGame -and $folderGame -notmatch 'Steamworks|DirectX|Redist|Launcher') {
                        return $folderGame
                    }
                }
            } catch {}
        }
    } catch {}
    return ""
}

$manager = $null
$loopTick = 0
$cachedGame = ""
try {
    $manager = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
} catch {}

while ($true) {
    $Source = "all"
    if ($SourceFile -and (Test-Path $SourceFile)) {
        try {
            $rawSrc = (Get-Content -Path $SourceFile -Raw -ErrorAction SilentlyContinue)
            if ($rawSrc) { $Source = $rawSrc.Trim() }
        } catch {}
    }

    $activeWin = Get-ActiveAppName
    if (($loopTick % 3) -eq 0) {
        $cachedGame = Get-RunningGameName
    }
    $loopTick++
    $activeGame = $cachedGame

    try {
        if (-not $manager) {
            $manager = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
        }
        $sessions = @($manager.GetSessions())
        $target = $null

        if ($Source -eq 'spotify') {
            $target = $sessions | Where-Object { $_.SourceAppUserModelId -match 'Spotify' } | Select-Object -First 1
        } elseif ($Source -eq 'applemusic') {
            $target = $sessions | Where-Object { $_.SourceAppUserModelId -match 'AppleMusic|iTunes' } | Select-Object -First 1
        } elseif ($Source -eq 'youtube') {
            $browsers = @($sessions | Where-Object { $_.SourceAppUserModelId -match 'chrome|msedge|brave|opera|firefox|vivaldi|waterfox|Microsoft\.AutoGenerated|YouTube' })
            $target = $browsers | Where-Object {
                $_.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing' -and
                ($_.SourceAppUserModelId -match 'YouTube|Microsoft\.AutoGenerated' -or (Await ($_.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])).Title -match 'YouTube')
            } | Select-Object -First 1
            if (-not $target) {
                $target = $browsers | Where-Object { $_.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing' } | Select-Object -First 1
            }
        } elseif ($Source -eq 'soundcloud') {
            $browsers = @($sessions | Where-Object { $_.SourceAppUserModelId -match 'chrome|msedge|brave|opera|firefox|vivaldi|waterfox|Microsoft\.AutoGenerated|SoundCloud' })
            $target = $browsers | Where-Object {
                $_.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing' -and
                ($_.SourceAppUserModelId -match 'SoundCloud|Microsoft\.AutoGenerated' -or (Await ($_.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])).Title -match 'SoundCloud')
            } | Select-Object -First 1
            if (-not $target) {
                $target = $browsers | Where-Object { $_.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing' } | Select-Object -First 1
            }
        } elseif ($Source -eq 'browser') {
            $browsers = @($sessions | Where-Object { $_.SourceAppUserModelId -match 'chrome|msedge|brave|opera|firefox|vivaldi|waterfox|Microsoft\.AutoGenerated' })
            $target = $browsers | Where-Object { $_.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing' } | Select-Object -First 1
            if (-not $target) {
                $target = $browsers | Select-Object -First 1
            }
        } else {
            $playingSessions = @($sessions | Where-Object { $_.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing' })
            $target = $playingSessions | Where-Object { $_.SourceAppUserModelId -match 'Spotify' } | Select-Object -First 1
            if (-not $target) {
                $target = $playingSessions | Select-Object -First 1
            }
            if (-not $target) {
                $target = $manager.GetCurrentSession()
            }
        }

        if (-not $target) {
            $emptyObj = [ordered]@{ playing = $false; activeWindow = $activeWin; activeGame = $activeGame }
            Write-Output ($emptyObj | ConvertTo-Json -Compress)
        } else {
            $playback = $target.GetPlaybackInfo()
            $status = $playback.PlaybackStatus.ToString()
            $props = Await ($target.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
            $timeline = $target.GetTimelineProperties()

            $pos = $timeline.Position.TotalSeconds
            if ($status -eq 'Playing' -and $timeline.LastUpdatedTime.Year -gt 2000) {
                $elapsed = ([DateTimeOffset]::UtcNow - $timeline.LastUpdatedTime.ToUniversalTime()).TotalSeconds
                if ($elapsed -gt 0 -and $elapsed -lt 300) {
                    $pos += $elapsed
                }
            }

            $obj = [ordered]@{
                playing = ($status -eq 'Playing')
                status = $status
                source = $target.SourceAppUserModelId
                activeWindow = $activeWin
                activeGame = $activeGame
                title = $props.Title
                artist = $props.Artist
                album = $props.AlbumTitle
                positionSec = [Math]::Round($pos, 2)
                durationSec = [Math]::Round($timeline.EndTime.TotalSeconds, 2)
            }
            Write-Output ($obj | ConvertTo-Json -Compress)
        }
    } catch {
        $errObj = [ordered]@{ playing = $false; activeWindow = $activeWin; activeGame = $activeGame }
        Write-Output ($errObj | ConvertTo-Json -Compress)
    }

    if ($Once) { break }
    Start-Sleep -Milliseconds 650
}
