# Compartilhamento de Viagens Criado por Abel Fernandez

Aplicativo web/PWA em tempo real com **Google Maps** onde, ao compartilhar uma viagem por link, código ou QR Code, **todos os participantes conseguem ver uns aos outros no mapa em tempo real — inclusive você**.

Pensado também para **viagens de moto e comboios de até 20 participantes**: leve, direto pelo navegador (sem precisar instalar na loja de apps), com tolerância de reconexão em serras/túneis, economia de bateria/4G e botão para manter a tela acesa no suporte do guidão.

## Funcionalidades

- **Visibilidade simétrica em tempo real**: todo mundo que entra na viagem aparece no mapa para todo mundo via WebSocket (incluindo quem criou a viagem).
- **Google Maps integrado**: pronto para usar a `Maps JavaScript API` oficial com marcadores personalizados, seta de direção ao se mover, rastro recente, distância em tempo real e botão **Abrir no Google Maps / Navegar até aqui**.
- **Modo Prévia automático (Esri World Street Map)**: funciona imediatamente sem precisar configurar nenhuma chave na hora do teste. Basta clicar em **Configurar Google Maps** no topo (ou configurar `.env`) para ativar o mapa oficial do Google.
- **Compartilhamento fácil**:
  - Link único (`/viagem/CODIGO`)
  - Botão direto para **WhatsApp**
  - **QR Code** gerado localmente pelo servidor (`/api/qr`)
  - Compartilhamento nativo no celular
- **Otimizado para viagens de moto (até 20 motos)**:
  - **Alerta automático de quem ficou para trás**: destaca no mapa (anel âmbar) e na lista quando uma moto se afasta do grupo além do limite escolhido (`500 m`, `1 km`, `2 km`, `5 km`, `10 km` ou `Desligado`), com botões diretos **Ver**, **Rota** e som opcional.
  - **Botão de reagrupamento em 1 toque**: marca um ponto de encontro especial no mapa e alerta todo o comboio em destaque (com rota direta no Google Maps) **sem apagar o destino final da viagem**.
  - Botão **Tela acesa** (Screen Wake Lock) para não apagar a tela no suporte do guidão.
  - Envio inteligente de GPS (envia a cada **3 segundos** ou imediatamente ao deslocar **25m+**), economizando bateria e dados móveis.
  - Tolerância de **90 segundos** para reconexão em túneis e trechos sem sinal 4G.
- **Destino / Ponto de encontro compartilhado**: busque um endereço ou toque direto no mapa para definir um destino visível para todo o grupo.
- **Status e avisos rápidos**: marque `A caminho`, `Parado`, `Pausa` ou `Cheguei!`, e envie balões rápidos no mapa (`Parada café`, `Trânsito aqui`, `Chego em 10 min`).
- **Modo Simulação integrado**: teste o movimento do seu pino e adicione amigos simulados (que se conectam via WebSocket real ao servidor) sem sair de casa.
- **Pronto para instalar no celular (PWA)**: inclui `manifest.json`, ícone e service worker.

## Como colocar no ar (HTTPS) e enviar no WhatsApp

Como a geolocalização do celular exige **HTTPS**, publique o servidor Node.js uma única vez e envie o link da viagem no grupo:

### Deploy rápido no Render (Blueprint pronto)

Este repositório já inclui o arquivo [`render.yaml`](render.yaml):

1. Acesse [render.com](https://render.com) e conecte sua conta do GitHub.
2. Clique em **New → Blueprint** (ou **Web Service**) e selecione este repositório.
3. O Render lerá automaticamente:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check:** `/api/health`
4. *(Opcional, recomendado para o mapa oficial)* Adicione a variável de ambiente:
   - `GOOGLE_MAPS_API_KEY` = sua chave do Google Cloud Console com **Maps JavaScript API** ativada.
5. O Blueprint já está configurado no **plano gratuito (`free` — US$ 0/mês)**: ele continua ativo enquanto recebe mensagens WebSocket das motos e hiberna apenas após 15 minutos sem tráfego (levando ~1 min para acordar no próximo acesso). Caso queira estabilidade extra sem reinícios ou espera ao abrir o link, você pode mudar para o plano pago (`0.5c-512mb`, antigo `starter`) quando quiser no painel do Render.

> Também funciona facilmente no **Railway**, **Fly.io** ou qualquer VPS Node.js 20+.

### Dicas para a viagem de moto

- No celular, o navegador pausa o GPS se a tela for bloqueada e o aparelho ficar no bolso (especialmente no iPhone/Safari). Use o celular no **suporte de guidão** com carregador USB e ative o botão **Tela acesa** dentro do app.
- Use o app para acompanhar o comboio nas paradas e reagrupar com **Todos no mapa**. Para navegação por voz no capacete, toque em **Rota** ou **Navegar até aqui** para abrir no Google Maps.

## Como executar localmente

```bash
npm install
npm start
```

Depois acesse `http://localhost:3000`.

## Como ativar o Google Maps oficial

1. No Google Cloud Console, crie uma chave de API com a **Maps JavaScript API** ativada (opcionalmente ative também **Geocoding API** / **Places API**).
2. Copie `.env.example` para `.env` e preencha:

```env
PORT=3000
GOOGLE_MAPS_API_KEY=SUA_CHAVE_AQUI
```

Ou cole a chave diretamente pela interface clicando no botão **Modo Prévia · Configurar Google Maps** no canto superior direito.

> **Dica de segurança**: antes de publicar na internet, restrinja sua chave no Google Cloud Console por **HTTP referrers** (domínio do seu site) para evitar uso indevido.
