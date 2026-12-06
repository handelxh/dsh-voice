param()

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled })
$zh = @($voices | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh*' })
$preferred = $zh | Where-Object { $_.VoiceInfo.Name -like '*Huihui*' } | Select-Object -First 1
if ($null -eq $preferred) { $preferred = $zh | Select-Object -First 1 }
if ($null -ne $preferred) {
  $synth.SelectVoice($preferred.VoiceInfo.Name)
}

$payload = @{
  ready = $true
  voice = if ($null -ne $preferred) { $preferred.VoiceInfo.Name } else { '' }
  culture = if ($null -ne $preferred) { $preferred.VoiceInfo.Culture.Name } else { '' }
}
Write-Output ($payload | ConvertTo-Json -Compress)
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  try {
    $request = $line | ConvertFrom-Json
  } catch {
    continue
  }
  $command = [string]$request.cmd
  if ($command -eq 'quit') { break }
  if ($command -eq 'stop') {
    try { $synth.SpeakAsyncCancelAll() } catch { }
    Write-Output '{"stopped":true}'
    [Console]::Out.Flush()
    continue
  }
  if ($command -eq 'speak') {
    $text = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$request.textB64))
    if ($text.Trim() -eq '') { Write-Output '{"empty":true}'; continue }
    $rate = 0
    if ($null -ne $request.rate) { $rate = [int]([Math]::Max(-10, [Math]::Min(10, [double]$request.rate))) }
    $synth.Rate = $rate
    try {
      $synth.SpeakAsync($text) | Out-Null
      Write-Output '{"started":true}'
    } catch {
      $message = $_.Exception.Message
      Write-Output (@{ error = $message } | ConvertTo-Json -Compress)
    }
    [Console]::Out.Flush()
  }
}
