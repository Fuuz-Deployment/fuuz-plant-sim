# Exports every slide of a .pptx to PNG (1600x900) with PowerPoint, for the study guide.
# powershell -File scripts/render-slides.ps1 -Pptx dist/bootcamp-301-student.pptx -OutDir dist/slides
param([Parameter(Mandatory)][string]$Pptx, [Parameter(Mandatory)][string]$OutDir)
$ErrorActionPreference = 'Stop'
$Pptx = (Resolve-Path $Pptx).Path
if (Test-Path $OutDir) { Remove-Item -Recurse -Force $OutDir }
New-Item -ItemType Directory -Force $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path
$app = New-Object -ComObject PowerPoint.Application
try {
  $p = $app.Presentations.Open($Pptx, $true, $false, $false)
  $i = 0
  foreach ($s in $p.Slides) { $i++; $s.Export((Join-Path $OutDir ("slide-{0:D2}.png" -f $i)), 'PNG', 1600, 900) }
  $p.Close()
  "exported $i slides to $OutDir"
} finally { $app.Quit() }
