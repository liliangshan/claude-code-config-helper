# Controlled PowerShell CLI. Only metadata is written to stdout.
if ($args.Count -eq 1 -and $args[0] -eq '--version') { [Console]::WriteLine('0.0.1'); exit 0 }
$i = [Array]::IndexOf($args, '--model')
if ($i -lt 0 -or $args[$i + 1] -ne 'fixture model' -or $args -notcontains '--print') { exit 2 }
[Console]::WriteLine('ready:argv-ok')
[Console]::Out.Flush()
Start-Sleep -Milliseconds 600
$count = 0
while ($null -ne ($line = [Console]::ReadLine())) {
    $count++
    [Console]::WriteLine(('ack:{0}:{1}' -f $count, $line.Length))
    [Console]::Out.Flush()
}
