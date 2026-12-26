use super::*;
use subtle::ConstantTimeEq;

pub async fn upgrade(
    State(app): State<App>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !same_origin(&headers, &uri, &app) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(64)
        .max_frame_size(64)
        .on_upgrade(move |socket| async move {
            let _ = relay(socket, app).await;
        })
}

async fn relay(mut socket: WebSocket, mut app: App) -> Result<()> {
    let mut session = app.audio_key.subscribe();
    let Some(Message::Text(key)) = timeout(Duration::from_secs(3), socket.recv())
        .await?
        .transpose()?
    else {
        return Ok(());
    };
    if !session
        .borrow_and_update()
        .as_ref()
        .is_some_and(|expected| bool::from(key.as_bytes().ct_eq(expected.as_bytes())))
    {
        return Ok(());
    }
    let Some(command) = &app.rover.command else {
        return Ok(());
    };
    let source = command.peer_addr()?.ip();
    // Only one active relay. Keep audio off the control WebSocket.
    let udp = UdpSocket::bind((command.local_addr()?.ip(), 5001)).await?;
    let mut renew = tokio::time::interval(Duration::from_millis(500));
    renew.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut packet = [0; 649];
    let mut last_ack = Instant::now();
    loop {
        tokio::select! {
            _ = app.shutdown.changed() => break,
            _ = session.changed() => break,
            msg = socket.recv() => match msg {
                Some(Ok(Message::Text(text))) if text == "recording" => last_ack = Instant::now(),
                Some(Ok(Message::Pong(_))) => (),
                _ => break,
            },
            _ = renew.tick() => {
                if last_ack.elapsed() > Duration::from_secs(2) { break; }
                let _ = app.rover.send("MIC").await;
            }
            result = udp.recv_from(&mut packet) => {
                let Ok((count, peer)) = result else { break };
                if peer.ip() != source || count != 648 || &packet[..4] != b"PCM1" { continue; }
                let msg = Message::Binary(bytes::Bytes::copy_from_slice(&packet[4..count]));
                if !matches!(timeout(Duration::from_millis(200), socket.send(msg)).await, Ok(Ok(()))) {
                    break;
                }
            }
        }
    }
    let _ = app.rover.send("MIC_OFF").await;
    Ok(())
}
