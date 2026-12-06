param(
  [Parameter(Mandatory = $true)][string]$TextB64,
  [int]$Rate = 0,
  [string]$Lang = 'auto',
  [Parameter(Mandatory = $true)][string]$OutPath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech

$text = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($TextB64))
if ($text.Trim() -eq '') { exit 2 }

$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled })
  $target = $Lang
  if ($target -eq 'auto' -or $target -eq '') {
    if ($text -match '[\u4e00-\u9fff]') { $target = 'zh' } else { $target = 'en' }
  }
  if ($target -eq 'zh') {
    $pool = @($voices | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh*' })
    $preferred = $pool | Where-Object { $_.VoiceInfo.Name -like '*Huihui*' } | Select-Object -First 1
    if ($null -eq $preferred) { $preferred = $pool | Select-Object -First 1 }
  } else {
    $pool = @($voices | Where-Object { $_.VoiceInfo.Culture.Name -like 'en*' })
    $preferred = $pool | Where-Object { $_.VoiceInfo.Name -like '*Zira*' } | Select-Object -First 1
    if ($null -eq $preferred) { $preferred = $pool | Select-Object -First 1 }
  }
  if ($null -ne $preferred) { $synth.SelectVoice($preferred.VoiceInfo.Name) }
  $synth.Rate = [int]([Math]::Max(-10, [Math]::Min(10, $Rate)))
  $synth.SetOutputToWaveFile($OutPath)
  $synth.Speak($text)
} finally {
  $synth.Dispose()
}
if (-not (Test-Path $OutPath)) { exit 3 }
Write-Output 'ok'
