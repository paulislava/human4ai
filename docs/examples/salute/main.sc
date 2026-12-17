init:
    $http.config({
        authService: {
            service: 'external',
            name: 'Authorization',
            value: '$human4aiAuth',
            settingType: 'HEADER'
        }
    });

theme: /
    state: Human4AI
        q!: *
        event!: noMatch
        event!: RUN_APP
        script:
            var request = $request.rawRequest || {};
            var payload = request.payload || {};
            var identity = request.uuid || {};
            var device = payload.device || {};
            var message = payload.message || {};
            var utterance = String(message.original_text || $request.query || '');
            var messageId = request.messageId;
            if (typeof messageId === 'number' && Math.floor(messageId) === messageId && Math.abs(messageId) > 9007199254740991) {
                messageId = String(messageId);
            }
            var messageName = request.messageName;
            if (messageName === 'RUN_APP' && /(?:ответь|скажи|передай) (?:моему )?агенту[ ,:]+\S/i.test(utterance)) {
                messageName = 'MESSAGE_TO_SKILL';
            }
            var event = {
                sessionId: request.sessionId,
                messageId: messageId,
                messageName: messageName,
                uuid: {
                    sub: identity.sub,
                    userChannel: identity.userChannel,
                    userId: identity.userId
                },
                payload: {
                    app_info: { projectId: (payload.app_info || {}).projectId },
                    device: { surface: device.surface, deviceId: device.deviceId, devicesId: device.devicesId },
                    new_session: payload.new_session === true || request.messageName === 'RUN_APP',
                    intent: payload.intent,
                    message: { original_text: utterance, asr_normalized_message: message.asr_normalized_message }
                }
            };
            var primaryWebhook = 'https://human4ai.example.org/salute/skill';
            var secondaryWebhook = '';
            function settings() {
                return {
                    authService: {
                        service: 'external',
                        name: 'Authorization',
                        value: '$human4aiAuth',
                        settingType: 'HEADER'
                    },
                    dataType: 'json',
                    timeout: secondaryWebhook ? 2500 : 3500,
                    headers: { 'Content-Type': 'application/json' },
                    body: { graph_payload: encodeURIComponent(JSON.stringify(event)) }
                };
            }
            var result = $http.post(primaryWebhook, settings());
            if (secondaryWebhook && !result.isOk && !(Number(result.status) >= 100)) {
                result = $http.post(secondaryWebhook, settings());
            }
            var answer = result.isOk && result.data && result.data.payload;
            var text = answer && answer.pronounceText || 'Не удалось связаться с агентом.';
            $response.replies = $response.replies || [];
            $response.replies.push({
                type: 'text',
                text: text,
                tts: text,
                auto_listening: Boolean(answer && answer.auto_listening && !answer.finished)
            });
