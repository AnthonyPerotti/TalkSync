# Gera assets/icon.ico (ícone do TalkSync.exe) desenhando o microfone em vários tamanhos.
# Uso: powershell -ExecutionPolicy Bypass -File scripts/make-icon.ps1
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $root 'assets'
New-Item -ItemType Directory -Force $outDir | Out-Null
$out = Join-Path $outDir 'icon.ico'

$bg = [System.Drawing.ColorTranslator]::FromHtml('#0E1013')
$accent = [System.Drawing.ColorTranslator]::FromHtml('#5EEAD4')

function New-RoundRect([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

function Draw-Icon([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.PixelOffsetMode = 'HighQuality'
  $g.Clear([System.Drawing.Color]::Transparent)

  $s = $size / 24.0  # desenho pensado numa grade de 24x24
  $g.FillPath((New-Object System.Drawing.SolidBrush $bg), (New-RoundRect 0 0 $size $size (5.5 * $s)))

  $stroke = [Math]::Max(1.6, 2.1 * $s)
  $pen = New-Object System.Drawing.Pen $accent, $stroke
  $pen.StartCap = 'Round'; $pen.EndCap = 'Round'; $pen.LineJoin = 'Round'
  $brush = New-Object System.Drawing.SolidBrush $accent

  # corpo do microfone (cápsula preenchida)
  $g.FillPath($brush, (New-RoundRect (8.6 * $s) (3.6 * $s) (6.8 * $s) (10.6 * $s) (3.4 * $s)))
  # suporte em U, haste e base
  $g.DrawArc($pen, (5.6 * $s), (5.2 * $s), (12.8 * $s), (11.6 * $s), 0, 180)
  $g.DrawLine($pen, (12 * $s), (16.9 * $s), (12 * $s), (19.6 * $s))
  $g.DrawLine($pen, (8.8 * $s), (19.8 * $s), (15.2 * $s), (19.8 * $s))

  $g.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  return ,$ms.ToArray()
}

# monta o .ico com imagens PNG (formato aceito pelo Windows Vista em diante)
$sizes = 16, 24, 32, 48, 64, 128, 256
$images = foreach ($sz in $sizes) { ,(Draw-Icon $sz) }

$fs = [System.IO.File]::Create($out)
$w = New-Object System.IO.BinaryWriter $fs
$w.Write([UInt16]0); $w.Write([UInt16]1); $w.Write([UInt16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $sz = $sizes[$i]; $len = $images[$i].Length
  $dim = if ($sz -ge 256) { 0 } else { $sz }
  $w.Write([byte]$dim); $w.Write([byte]$dim); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([UInt16]1); $w.Write([UInt16]32); $w.Write([UInt32]$len); $w.Write([UInt32]$offset)
  $offset += $len
}
foreach ($img in $images) { $w.Write($img) }
$w.Close()
Write-Output "Criado: $out"

# prévia em PNG para conferir
[System.IO.File]::WriteAllBytes((Join-Path $outDir 'icon-256.png'), $images[-1])
