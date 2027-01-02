package edu.baylor.ecs.cloudhubs.mvp.MVPComponents.api.component.endpoint.extractors;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import edu.university.ecs.lab.common.models.ir.Field;
import edu.university.ecs.lab.common.models.ir.JClass;
import edu.university.ecs.lab.common.models.ir.Microservice;
import edu.university.ecs.lab.common.models.ir.MicroserviceSystem;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.nio.file.Path;
import java.util.Set;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class DTOSchemaIntrospectorTest {

    /** Returns the example value generated for a request body with this one field. */
    private JsonNode example(String fieldType, String fieldName) throws Exception {
        Field field = new Field();
        field.setName(fieldName);
        field.setFieldType(fieldType);

        JClass body = new JClass();
        body.setName("Body");
        body.setFields(Set.of(field));

        Microservice service = new Microservice(
                null, "svc", "https://github.com/org/svc", "c1", Path.of("svc"));
        service.setEntities(Set.of(body));
        MicroserviceSystem system = new MicroserviceSystem();
        system.setMicroservices(Set.of(service));

        String json = new DTOSchemaIntrospector(system).generateJsonExample("Body");
        return new ObjectMapper().readTree(json).get(fieldName);
    }

    @Test
    void givesAnIntFieldNamedLikeTextANumber() throws Exception {
        assertTrue(example("int", "seatType").isInt());
    }

    @ParameterizedTest
    @CsvSource({
            "int, status", "Integer, documentType", "long, userId", "Long, createdTime",
            "BigInteger, count", "short, zipCode", "byte, code", "int, unitPrice",
    })
    void givesEveryWholeNumberTypeAWholeNumber(String type, String name) throws Exception {
        assertTrue(example(type, name).isIntegralNumber());
    }

    @ParameterizedTest
    @CsvSource({"double, updateRate", "Float, statusWeight", "BigDecimal, price"})
    void givesEveryDecimalTypeANumber(String type, String name) throws Exception {
        assertTrue(example(type, name).isNumber());
    }

    @ParameterizedTest
    @CsvSource({"boolean, enableTravelDateQuery", "Boolean, sendStatus", "boolean, valid"})
    void givesBooleanFieldsABoolean(String type, String name) throws Exception {
        assertTrue(example(type, name).isBoolean());
    }

    @Test
    void givesUuidFieldsAValidUuid() throws Exception {
        assertDoesNotThrow(() -> UUID.fromString(example("UUID", "orderId").asText()));
    }

    @Test
    void givesListItemsAValueOfTheItemType() throws Exception {
        JsonNode items = example("List<Integer>", "seatTypes");

        assertTrue(items.isArray());
        assertTrue(items.get(0).isInt());
    }

    @ParameterizedTest
    @CsvSource({
            "String, email, user@example.com", "String, trainType, DEFAULT",
            "String, status, ACTIVE", "Object, userId, 12345",
            "String, totalPrice, 10", "String, price, 99.99", "String, enabled, true",
    })
    void stillUsesTheNameForTextAndUntypedFields(String type, String name, String expected) throws Exception {
        assertEquals(expected, example(type, name).textValue());
    }
}
