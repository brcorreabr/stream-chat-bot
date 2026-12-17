# Lê (somente leitura) o texto das mensagens visíveis na janela do Discord via UI Automation do Windows.
# Saída: o texto em UTF-8 no stdout. Códigos de saída: 0 ok, 2 janela não encontrada, 3 lista de mensagens não encontrada.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$listCond = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::List)

$proc = Get-Process Discord -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) { exit 2 }
$root = $A::FromHandle($proc.MainWindowHandle)

# O Chromium só liga a acessibilidade depois da primeira consulta: tenta algumas vezes.
for ($try = 0; $try -lt 4; $try++) {
  $list = $root.FindAll($scope::Descendants, $listCond) | Where-Object { $_.Current.Name -like 'Mensagens em*' -or $_.Current.Name -like 'Messages in*' } | Select-Object -First 1
  if ($list) {
    $texts = foreach ($el in $list.FindAll($scope::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) { try { $el.Current.Name } catch {} }
    [Console]::Out.Write((($texts | Where-Object { $_ }) -join "`n"))
    exit 0
  }
  Start-Sleep -Milliseconds 1500
}
exit 3
