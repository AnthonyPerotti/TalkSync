# TalkSync

Intercomunicador de voz pela rede local. Roda um servidor no PC e todo mundo entra pelo navegador, no computador ou no celular, sem instalar nada.

- Escolha o seu nome de usuário, o microfone e onde sai o áudio
- Crie salas com o nome que quiser (o servidor começa sem nenhuma sala) e entre nelas
- Dentro da sala: mute a si mesmo ou mute/abaixe o volume de outra pessoa (só para você)
- Modo **microfone aberto** ou **aperte para falar** (botão na tela ou barra de espaço no PC)
- Indicador de quem está falando, troca de microfone e de saída sem sair da sala

O áudio vai direto entre os aparelhos (WebRTC). O servidor só entrega o site e apresenta as pessoas umas às outras.

## Como usar (executável)

1. Copie o **`TalkSync.exe`** para o PC que vai ser o servidor (não precisa instalar nada, nem o Node).
2. Dê dois cliques. Abre uma janela preta com os endereços e o navegador abre sozinho no TalkSync.
3. Nos celulares e nos outros PCs da mesma rede, digite **`https://talksync.local`** ou aponte a câmera para o QR code que aparece na janela (ou no botão **Convidar pessoas** do site).
4. Deixe a janela aberta enquanto usarem. Para desligar, feche a janela.

### Endereço sem IP: `talksync.local`

O servidor se anuncia na rede local pelo nome `talksync.local` (mDNS, o mesmo sistema que impressoras e Chromecast usam). Funciona em iPhone, Mac e Windows 10/11; em alguns Android antigos o nome `.local` não abre: nesse caso use o QR code, que leva direto ao IP, ou o endereço com IP mostrado na janela.

Para usar outro nome (por exemplo, duas redes com dois servidores), defina a variável `TALKSYNC_HOST`: `TALKSYNC_HOST=recepcao` vira `https://recepcao.local`.

Na primeira vez o Windows pode mostrar:
- **"O Windows protegeu o computador" (SmartScreen):** clique em **Mais informações → Executar assim mesmo**. Aparece porque o executável não tem assinatura digital.
- **Firewall:** permita o acesso em **redes privadas**, senão os outros aparelhos não conseguem abrir o site.

## Gerar o executável

Precisa do [Node.js](https://nodejs.org) 20 ou mais novo, no PC onde vai gerar.

```powershell
npm install
```

```powershell
npm run build
```

O arquivo sai em `dist/TalkSync.exe` (cerca de 90 MB, porque leva o Node junto). Ele roda em Windows 64 bits; para outro sistema, gere o build nele.

O ícone do executável é o `assets/icon.ico`. Para trocar, substitua esse arquivo (ou edite o desenho em `scripts/make-icon.ps1` e rode `powershell -ExecutionPolicy Bypass -File scripts/make-icon.ps1`).

## Rodar sem gerar o executável (desenvolvimento)

```powershell
npm start
```

Neste PC abra `http://localhost`; nos outros aparelhos, o endereço `https://` mostrado no terminal.

### Aviso de certificado (normal)

O celular só libera o microfone em sites **HTTPS**. Na primeira execução o servidor cria um certificado próprio na pasta `certs` (ao lado do `TalkSync.exe`), e o navegador mostra um aviso de "conexão não particular". Clique em **Avançado → Continuar para o site** (no iPhone: **Mostrar detalhes → visitar este site**). Isso é feito uma vez por aparelho.

Se o Windows perguntar sobre o Firewall na primeira execução, permita o acesso em **redes privadas**, senão os outros aparelhos não conseguem abrir o site.

### Portas

- **`443`** — porta principal, a padrão do HTTPS, por isso o endereço não precisa de `:porta`. Ela aceita HTTPS e HTTP ao mesmo tempo: em `localhost` o HTTP abre o site direto (sem aviso de certificado); vindo de outro aparelho, redireciona para o HTTPS. Se a 443 estiver ocupada por outro programa, o TalkSync usa a **`41443`** e mostra o endereço com a porta (`https://talksync.local:41443`).
- **`80`** — opcional, só para quem digitar o endereço sem `https://`: redireciona para o HTTPS. Se estiver ocupada, é ignorada.
- **`5353/UDP`** — anúncio do nome `talksync.local` (mDNS).

Para forçar outras portas, use as variáveis `PORT` (principal) e `HTTP_PORT` (redirecionamento):

```powershell
$env:PORT = '42443'; npm start
```

## Versões e releases

Cada commit enviado para a branch `main` no GitHub dispara o workflow [`release.yml`](.github/workflows/release.yml), que:

1. calcula a próxima versão somando 1 à última já publicada (`v0.1.1`, `v0.1.2`, `v0.1.3`…), olhando as tags do repositório, então o número nunca se repete;
2. gera o `TalkSync.exe` com essa versão;
3. cria a tag e um release no GitHub com o `TalkSync.exe` anexado.

Para começar uma nova série (ex.: `0.2.x` ou `1.0.x`), mude a versão em `package.json` para `0.2.0` ou `1.0.0`; os releases seguintes continuam a partir dela. A versão aparece na janela do servidor e no canto do site.

## Wi-Fi instável e tela desligada

- Se a conexão com o servidor cair (Wi-Fi oscilando), o áudio continua: ele vai direto entre os aparelhos. O app reconecta sozinho e retoma a mesma sessão, sem sair da sala. Quem ficar sem sinal continua na sala por até 3 minutos, marcado como "Sem sinal · esperando voltar…".
- Cada ligação é vigiada pelos dois lados: se não conectar em 8 s ou ficar instável por 3 s, ela é religada; se isso não resolver, é refeita do zero.
- **Android (Chrome):** a chamada continua com a tela desligada ou com outro app na frente, com microfone e áudio ativos.
- **iPhone (Safari):** o iOS pausa o microfone quando a tela bloqueia. Ao desbloquear, o app reabre o microfone sozinho, mas enquanto a tela está bloqueada o iPhone não envia voz.

## Limitações conhecidas

- **iPhone/iPad (Safari):** o navegador não permite escolher a saída de áudio nem o volume por pessoa; o som sai pelo padrão do aparelho e o volume é o do próprio iPhone.
- As salas ficam na memória do servidor: se ele reiniciar, as salas somem.
- Cada pessoa conecta direto com todas as outras da sala. Funciona bem até umas 8–10 pessoas por sala.
- Feito para rede local; não atravessa a internet (não usa servidor STUN/TURN).
